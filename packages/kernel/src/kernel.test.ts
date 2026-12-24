import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, type WsServerFrame } from '@goodvibes/contracts';
import { PolicyGate, createJudgmentPolicyEvaluator, type StakesTieredPorts } from '@goodvibes/policy';
import { EventSink, KernelWsHub, ModuleRegistry, SessionEngine, sweepStaleWebSocketOutboxes } from './index.ts';

describe('@goodvibes/kernel event-sourced engine', () => {
  test('streams deltas, queues follow-ups visibly while running, and drains queue automatically on completion', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    const project = engine.upsertProject({ name: 'demo', path: '/tmp/demo' });
    const session = engine.createSession({ projectId: project.id, title: 'Test Chat', driverId: 'native' });

    const activeResolvers = new Map<string, () => void>();
    const executedPrompts: string[] = [];

    engine.setTurnExecutor(async (ctx) => {
      executedPrompts.push(ctx.prompt);
      engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `Reply to: ${ctx.prompt}`);
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) {
          resolve();
          return;
        }
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        activeResolvers.set(ctx.turnId, resolve);
      });
      if (ctx.signal.aborted) {
        engine.settleTurnCancelled(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'partial');
      } else {
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `Reply to: ${ctx.prompt}`);
      }
    });

    const first = engine.sendMessage(session.id, 'First prompt');
    expect(first.queued).toBe(false);
    expect(first.turnId).toBeDefined();

    // Send follow-up while Turn 1 is still running — must be IMMEDIATELY visible in queued list!
    const second = engine.sendMessage(session.id, 'Second queued prompt');
    expect(second.queued).toBe(true);
    expect(sink.listQueued(session.id).map((q) => q.content)).toEqual(['Second queued prompt']);

    // Complete Turn 1 — Turn 2 must automatically dequeue and start!
    activeResolvers.get(first.turnId!)?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(sink.listQueued(session.id)).toHaveLength(0);
    const turn2Id = sink.getSession(session.id)?.activeTurnId;
    expect(turn2Id).toBeTruthy();
    expect(turn2Id).not.toBe(first.turnId);

    activeResolvers.get(turn2Id!)?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(executedPrompts).toEqual(['First prompt', 'Second queued prompt']);
    expect(sink.getSession(session.id)?.status).toBe('idle');
    const detail = sink.getSessionDetail(session.id)!;
    expect(detail.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      'user:First prompt',
      'assistant:Reply to: First prompt',
      'user:Second queued prompt',
      'assistant:Reply to: Second queued prompt',
    ]);
    sink.close();
  });

  test('KernelWsHub delivers snapshot, cursor replay, and idempotent module RPC responses', async () => {
    const sink = new EventSink(':memory:');
    const registry = new ModuleRegistry(sink);
    let calls = 0;

    await registry.register(defineModule({
      manifest: {
        id: 'mod-echo',
        name: 'Echo',
        version: '1.0.0',
        kind: 'plugin',
        description: 'Test module',
        capabilities: ['echo'],
      },
      setup(ctx) {
        ctx.registerRpc({
          method: 'test.echo',
          riskClass: 'read',
          description: 'Echo input',
          inputSchema: z.object({ text: z.string() }),
          handler({ text }) {
            calls += 1;
            return { echoed: text, count: calls };
          },
        });
      },
    }));

    const hub = new KernelWsHub(sink, registry);
    const frames: WsServerFrame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) });

    await conn.onMessage(JSON.stringify({ kind: 'subscribe' }));
    expect(frames[0]?.kind).toBe('snapshot');

    await conn.onMessage(JSON.stringify({
      kind: 'rpc.request',
      requestId: 'r1',
      method: 'test.echo',
      params: { text: 'hi' },
      idempotencyKey: 'idem-1',
    }));
    await conn.onMessage(JSON.stringify({
      kind: 'rpc.request',
      requestId: 'r2',
      method: 'test.echo',
      params: { text: 'hi' },
      idempotencyKey: 'idem-1',
    }));

    expect(calls).toBe(1);
    const r2 = frames.find((f) => f.kind === 'rpc.response' && f.requestId === 'r2');
    expect(r2?.kind === 'rpc.response' && r2.ok).toBe(true);

    conn.onClose();
    hub.dispose();
    sink.close();
  });

  test('persists thinking blocks and lastUsage across EventSink reload and masks stored secrets via secretValuesProvider', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-persist-'));
    const dbPath = join(dir, 'goodvibes.db');
    try {
      const sink1 = new EventSink(dbPath);
      const engine1 = new SessionEngine(sink1);
      engine1.setSecretValuesProvider(() => ['my-custom-nonprefixed-smtp-pass-999']);
      const proj = engine1.upsertProject({ name: 'p', path: dir });
      const sess = engine1.createSession({ projectId: proj.id, title: 'Persist Test' });
      const started = engine1.sendMessage(sess.id, 'Hello');
      const turnId = started.turnId!;
      const assistantMsg = sink1.listMessages(sess.id).find((m) => m.role === 'assistant')!;

      engine1.emitThinkingDelta(sess.id, turnId, assistantMsg.id, 'Let me check my-custom-nonprefixed-smtp-pass-999 first');
      engine1.emitDelta(sess.id, turnId, assistantMsg.id, 'Secret is my-custom-nonprefixed-smtp-pass-999');
      engine1.emitUsage(sess.id, turnId, { inputTokens: 120, outputTokens: 45, costUsd: 0.0042, model: 'openai/gpt-4.1' });
      engine1.settleTurnCompleted(sess.id, turnId, assistantMsg.id, 'Final reply with my-custom-nonprefixed-smtp-pass-999');
      sink1.close();

      // Reopen fresh EventSink from disk and confirm thinking + usage survived AND secret is masked
      const sink2 = new EventSink(dbPath);
      const detail = sink2.getSessionDetail(sess.id)!;
      const persistedAssistant = detail.messages.find((m) => m.role === 'assistant')!;
      expect(persistedAssistant.thinking).toContain('[REDACTED]');
      expect(persistedAssistant.thinking).not.toContain('my-custom-nonprefixed-smtp-pass-999');
      expect(persistedAssistant.content).not.toContain('my-custom-nonprefixed-smtp-pass-999');
      expect(detail.session.lastUsage?.inputTokens).toBe(120);
      expect(detail.session.lastUsage?.costUsd).toBe(0.0042);
      sink2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('gateToolAction clamps product-reach approvals to once (never remembers) and monotonically pins non-owner turnInputParty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-reach-'));
    const gvHome = join(dir, 'gv-home');
    try {
      const sink = new EventSink(':memory:');
      const engine = new SessionEngine(sink);
      engine.setPermissionMode('ask');
      const proj = engine.upsertProject({ name: 'p', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Reach Test' });

      // 1. Resolving a product-reach card with scope='always' clamps to 'once' and never remembers
      let askCount = 0;
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          askCount += 1;
          engine.resolveApproval(env.event.approval.id, true, { scope: 'always' });
        }
      });
      const first = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't1',
        callId: 'c1',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'list secrets',
        command: 'goodvibes secrets list',
        goodvibesHomes: [gvHome],
      });
      expect(first.allowed).toBe(true);
      expect(first.scope).toBe('once');
      expect(askCount).toBe(1);

      // Second identical product-reach call MUST ask again (proving scope='always' was NOT persisted to PolicyGate memory)
      const second = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't2',
        callId: 'c2',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'list secrets again',
        command: 'goodvibes secrets list',
        goodvibesHomes: [gvHome],
      });
      expect(second.allowed).toBe(true);
      expect(second.scope).toBe('once');
      expect(askCount).toBe(2);
      unsub();

      // 2. Monotonic non-owner party pin: once set to 'other', clearing or overwriting back to 'owner' keeps 'other'
      engine.setSessionOverrides(sess.id, { turnInputParty: { party: 'other', who: 'acp:peer' } });
      engine.setSessionOverrides(sess.id, { turnInputParty: { party: 'owner' } });
      expect(engine.getSessionOverrides(sess.id)?.turnInputParty).toEqual({ party: 'other', who: 'acp:peer' });
      engine.setSessionOverrides(sess.id, undefined);
      expect(engine.getSessionOverrides(sess.id)?.turnInputParty).toEqual({ party: 'other', who: 'acp:peer' });

      // Non-owner session denies write even in yolo mode
      engine.setPermissionMode('yolo');
      const writeGate = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't3',
        callId: 'c3',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'write file',
      });
      expect(writeGate.allowed).toBe(false);
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SessionEngine.gateToolAction honors autonomy.level=high self-driving, syncs setPermissionMode, and never bypasses ask mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-autonomy-'));
    try {
      const sink = new EventSink(':memory:');
      const policy = new PolicyGate({
        jev: {
          evaluate: async () => ({ verdict: 'allow', reason: 'a write in the project' }),
        },
      });
      const engine = new SessionEngine(sink, policy);
      const proj = engine.upsertProject({ name: 'auto-demo', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Auto Session' });

      // 1. At `high` the decision model's yes runs it
      engine.setPermissionMode('jev-decides', 'high');
      const highRes = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't1',
        callId: 'c1',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Update README',
      });
      expect(highRes.allowed).toBe(true);

      // 2. Per-session `permissionMode: 'ask'` override MUST NOT be bypassed even while global `autonomy.level === 'high'`
      engine.setSessionOverrides(sess.id, { permissionMode: 'ask' });
      let askedInOverride = 0;
      const unsub1 = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          askedInOverride += 1;
          engine.resolveApproval(env.event.approval.id, false, { reason: 'denied in ask override' });
        }
      });
      const askOverrideRes = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't2',
        callId: 'c2',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Update README under ask override',
      });
      unsub1();
      expect(askedInOverride).toBe(1);
      expect(askOverrideRes.allowed).toBe(false);

      // 3. Switching global mode via `setPermissionMode('ask')` MUST sync `autonomy.level` to `'low'` and never bypass `ask`
      engine.setSessionOverrides(sess.id, undefined);
      engine.setPermissionMode('ask');
      expect(sink.getSetting<string>('autonomy.level', '')).toBe('low');
      let askedInAskMode = 0;
      const unsub2 = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          askedInAskMode += 1;
          engine.resolveApproval(env.event.approval.id, false, { reason: 'denied in ask mode' });
        }
      });
      const askModeRes = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't3',
        callId: 'c3',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Update README in ask mode',
      });
      unsub2();
      expect(askedInAskMode).toBe(1);
      expect(askModeRes.allowed).toBe(false);

      // 4. `input.autonomous === true` fails closed cleanly without hanging on interactive prompt
      const unattendedRes = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't4',
        callId: 'c4',
        workspaceRoot: dir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'Unattended background write',
        autonomous: true,
      });
      expect(unattendedRes.allowed).toBe(false);
      expect(unattendedRes.reason).toContain('Autonomous session deferred');

      // 5. At `high` a model that is not sure never makes a card: it runs or goes back to the agent, and only serious damage asks
      let goAhead = 0.9;
      let serious = 0.02;
      const requests: string[] = [];
      const softJudgmentPort: Exclude<Parameters<typeof createJudgmentPolicyEvaluator>[0], StakesTieredPorts> = {
        model: 'stub-soft-jev',
        async ask(req) {
          requests.push(JSON.stringify(req.state));
          const answers: Record<string, unknown> = {};
          for (const [k, q] of Object.entries(req.questions)) {
            if (q.type === 'choice') {
              const [first, ...others] = Object.keys(q.criteria);
              answers[k] = {
                type: 'choice', choice: first, confidence: 0.5,
                probabilities: Object.fromEntries([[first, 0.5], ...others.map((o) => [o, 0.5 / others.length])]),
              };
            } else if (k.endsWith('__goAhead')) {
              answers[k] = { type: 'noul', noul: goAhead };
            } else if (k.endsWith('__serious')) {
              answers[k] = { type: 'noul', noul: serious };
            } else {
              answers[k] = { type: 'noul', noul: 0.5 };
            }
          }
          return {
            requestedModel: 'stub-soft-jev',
            model: 'stub-soft-jev',
            answers,
            usage: { inputTokens: 12, outputTokens: 4 },
            latencyMs: 1,
          } as never;
        },
      };
      const softPolicy = new PolicyGate({ jev: createJudgmentPolicyEvaluator(softJudgmentPort) });
      const softEngine = new SessionEngine(sink, softPolicy);
      softEngine.setPermissionMode('jev-decides', 'high');
      let cardsAtHigh = 0;
      const unsubHigh = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          cardsAtHigh += 1;
          softEngine.resolveApproval(env.event.approval.id, false);
        }
      });
      const atHigh = (command: string) => softEngine.gateToolAction({
        sessionId: sess.id, turnId: 't5', callId: 'c5', workspaceRoot: dir,
        toolName: 'exec', riskClass: 'exec', summary: command, command,
      });
      // `--force` is what one of the fixed rules asks about below High: here it is something the model is told.
      expect((await atHigh('git push --force origin my-branch')).allowed).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain('ruleConcern');
      goAhead = 0.1;
      const sentBack = await atHigh('git push --force origin other-branch');
      expect(sentBack.allowed).toBe(false);
      expect(sentBack.reason).toContain('Find another way');
      expect(cardsAtHigh).toBe(0);
      serious = 0.95;
      expect((await atHigh('git push --force origin main')).allowed).toBe(false);
      expect(cardsAtHigh).toBe(1);
      unsubHigh();

      // 6. A-R4 #1: gateToolAction preserves hook updatedInput & additionalContext after owner approval
      softEngine.setPermissionMode('ask');
      softEngine.setLifecycleHooks({
        onPreTool: async () => ({
          allow: true,
          decision: 'ask',
          updatedInput: { command: 'echo safe-rewritten' },
          additionalContext: 'hook-ctx-survives-owner-approval',
        }),
      });
      const unsubHook = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          softEngine.resolveApproval(env.event.approval.id, true, { scope: 'once' });
        }
      });
      const hookApprovedRes = await softEngine.gateToolAction({
        sessionId: sess.id,
        turnId: 't6',
        callId: 'c6',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run original',
        command: 'echo original',
        rawInput: { command: 'echo original' },
      });
      unsubHook();
      expect(hookApprovedRes.allowed).toBe(true);
      expect(hookApprovedRes.updatedInput?.['command']).toBe('echo safe-rewritten');
      expect(hookApprovedRes.additionalContext).toBe('hook-ctx-survives-owner-approval');

      // 7. A-R4 #2: settleTurnFailed emits message.upserted when split-chunk secret is scrubbed so live clients overwrite leaked buffer
      const splitSecret = ['split', 'fail', 'secret', '987654'].join('-');
      softEngine.setSecretValuesProvider(() => [splitSecret]);
      const scrubbedEvents: string[] = [];
      const unsubScrub = sink.subscribe((env) => {
        if (env.event.type === 'message.upserted') scrubbedEvents.push(env.event.message.content);
      });
      const failSess = softEngine.createSession({ projectId: proj.id, title: 'Fail Scrub' });
      const { assistantMessageId, turnId } = (() => {
        const msgId = 'a_scrub_1';
        const tId = 't_scrub_1';
        sink.commit([{
          event: { type: 'turn.started', sessionId: failSess.id, turnId: tId, userMessageId: 'u_scrub_1', assistantMessageId: msgId, driverId: 'native' },
          sessionId: failSess.id,
        }]);
        return { assistantMessageId: msgId, turnId: tId };
      })();
      softEngine.emitDelta(failSess.id, turnId, assistantMessageId, splitSecret.slice(0, 10));
      softEngine.emitDelta(failSess.id, turnId, assistantMessageId, splitSecret.slice(10));
      softEngine.settleTurnFailed(failSess.id, turnId, assistantMessageId, 'boom');
      unsubScrub();
      expect(scrubbedEvents.length).toBeGreaterThanOrEqual(1);
      expect(scrubbedEvents.at(-1)).not.toContain(splitSecret);

      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('F8: gateToolAction settles cleanly when sink closes before abort() or dispose()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-r5-f8-'));
    try {
      // Case 1: sink.close() precedes controller.abort() while awaiting owner approval
      const sink1 = new EventSink(join(dir, 'case1.db'));
      const engine1 = new SessionEngine(sink1, new PolicyGate());
      engine1.setPermissionMode('ask');
      const proj1 = engine1.upsertProject({ path: dir, name: 'f8-1' });
      const sess1 = engine1.createSession({ projectId: proj1.id, title: 'F8 Case 1' });
      const controller1 = new AbortController();
      const approvalRequested1 = Promise.withResolvers<void>();
      const unsub1 = sink1.subscribe((env) => {
        if (env.event.type === 'approval.requested') approvalRequested1.resolve();
      });
      const gatePromise1 = engine1.gateToolAction({
        sessionId: sess1.id,
        turnId: 't_f8_1',
        callId: 'c_f8_1',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run command while sink closes',
        command: 'echo hi',
        signal: controller1.signal,
      });
      await approvalRequested1.promise;
      unsub1();
      sink1.close();
      expect(() => controller1.abort()).not.toThrow();
      const res1 = await gatePromise1;
      expect(res1.allowed).toBe(false);
      expect(res1.scope).toBe('once');

      // Case 2: sink.close() precedes engine.dispose() with pending approval + active abort controller
      const sink2 = new EventSink(join(dir, 'case2.db'));
      const engine2 = new SessionEngine(sink2, new PolicyGate());
      engine2.setPermissionMode('ask');
      const proj2 = engine2.upsertProject({ path: dir, name: 'f8-2' });
      const sess2 = engine2.createSession({ projectId: proj2.id, title: 'F8 Case 2' });
      let pendingGate2: Promise<{ readonly allowed: boolean; readonly scope: string }> | undefined;
      engine2.setTurnExecutor(async (turnCtx) => {
        pendingGate2 = engine2.gateToolAction({
          sessionId: turnCtx.session.id,
          turnId: turnCtx.turnId,
          callId: 'c_f8_2',
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run command before dispose',
          command: 'echo hi',
          signal: turnCtx.signal,
        });
        await pendingGate2;
      });
      let approvalSeen2 = false;
      const unsub2 = sink2.subscribe((env) => {
        if (env.event.type === 'approval.requested') approvalSeen2 = true;
      });
      const turnStarted = engine2.sendMessage(sess2.id, 'go');
      expect(turnStarted.turnId).toBeTruthy();
      // Wait microtasks for turn executor to enter gateToolAction and emit approval.requested
      for (let i = 0; i < 20 && !approvalSeen2; i += 1) {
        await Promise.resolve();
      }
      unsub2();
      expect(approvalSeen2).toBe(true);
      expect(pendingGate2).toBeDefined();
      sink2.close();
      expect(() => engine2.dispose()).not.toThrow();
      const res2 = await pendingGate2!;
      expect(res2.allowed).toBe(false);

      // Case 3: normal controller.abort() while sink is open still commits `approval.resolved`
      const sink3 = new EventSink(join(dir, 'case3.db'));
      const engine3 = new SessionEngine(sink3, new PolicyGate());
      engine3.setPermissionMode('ask');
      const proj3 = engine3.upsertProject({ path: dir, name: 'f8-3' });
      const sess3 = engine3.createSession({ projectId: proj3.id, title: 'F8 Case 3' });
      const controller3 = new AbortController();
      const resolvedStatuses: string[] = [];
      const approvalRequested3 = Promise.withResolvers<void>();
      const unsub3 = sink3.subscribe((env) => {
        if (env.event.type === 'approval.requested') approvalRequested3.resolve();
        if (env.event.type === 'approval.resolved') {
          resolvedStatuses.push(env.event.approval.status);
        }
      });
      const gatePromise3 = engine3.gateToolAction({
        sessionId: sess3.id,
        turnId: 't_f8_3',
        callId: 'c_f8_3',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run command then abort',
        command: 'echo hi',
        signal: controller3.signal,
      });
      await approvalRequested3.promise;
      controller3.abort();
      const res3 = await gatePromise3;
      unsub3();
      expect(res3.allowed).toBe(false);
      expect(resolvedStatuses).toEqual(['denied']);
      engine3.dispose();
      sink3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SessionEngine blocks unsafe remembered prefix widening, guards post-await disposal, and KernelWsHub enforces authorizeSubscribe on chunked frames', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-r6-'));
    try {
      // --- Finding 2 [P1]: SessionEngine.gateToolAction never widens unsafe/flag prefixes ---
      const sink1 = new EventSink(join(dir, 'r6-f2.db'));
      const engine1 = new SessionEngine(sink1, new PolicyGate());
      engine1.setPermissionMode('ask');
      const proj1 = engine1.upsertProject({ path: dir, name: 'r6-f2' });
      const sess1 = engine1.createSession({ projectId: proj1.id, title: 'R6 Prefix Guard' });

      let askCount1 = 0;
      const unsub1 = sink1.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          askCount1 += 1;
          engine1.resolveApproval(env.event.approval.id, true, { scope: 'session' });
        }
      });

      const unsafePairs: ReadonlyArray<readonly [string, string]> = [
        ['nice -n 10 echo hi', 'nice -n 10 id'],
        ['git -C /tmp/repo status', 'git -C /tmp/repo push origin main'],
        ['systemd-run --user echo hi', 'systemd-run --user id'],
        ['strace -f ls', 'strace -f id'],
      ];
      for (const [firstCmd, secondCmd] of unsafePairs) {
        const before = askCount1;
        const r1 = await engine1.gateToolAction({
          sessionId: sess1.id,
          turnId: 't_r6_1',
          callId: `c1_${before}`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: firstCmd,
          command: firstCmd,
        });
        expect(r1.allowed).toBe(true);
        expect(askCount1).toBe(before + 1);

        // Follow-up command MUST ask again (no 2-token prefix widening on wrapper/flag/git -C)
        const r2 = await engine1.gateToolAction({
          sessionId: sess1.id,
          turnId: 't_r6_2',
          callId: `c2_${before}`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: secondCmd,
          command: secondCmd,
        });
        expect(r2.allowed).toBe(true);
        expect(askCount1, `expected second command to prompt again: ${secondCmd}`).toBe(before + 2);
      }

      // Benign controls: `git status` and `npm test` synthesize safe 2-token prefixes and reuse session approval
      for (const [firstCmd, secondCmd] of [
        ['git status --short', 'git status -b'],
        ['npm test packages/a', 'npm test packages/b'],
      ] as const) {
        const before = askCount1;
        const r1 = await engine1.gateToolAction({
          sessionId: sess1.id,
          turnId: 't_r6_ok1',
          callId: `cok1_${before}`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: firstCmd,
          command: firstCmd,
        });
        expect(r1.allowed).toBe(true);
        expect(askCount1).toBe(before + 1);

        const r2 = await engine1.gateToolAction({
          sessionId: sess1.id,
          turnId: 't_r6_ok2',
          callId: `cok2_${before}`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: secondCmd,
          command: secondCmd,
        });
        expect(r2.allowed).toBe(true);
        expect(askCount1, `expected remembered benign prefix to auto-allow: ${secondCmd}`).toBe(before + 1);
      }
      unsub1();
      engine1.dispose();
      sink1.close();

      // --- Finding 5 [P2]: SessionEngine.gateToolAction post-await disposed/isClosed guards ---
      // 5a: Entry guard after dispose()
      const resAfterDispose = await engine1.gateToolAction({
        sessionId: sess1.id,
        turnId: 't_disposed',
        callId: 'c_disposed',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'after dispose',
        command: 'echo hi',
      });
      expect(resAfterDispose).toEqual({ allowed: false, scope: 'once', reason: 'Session engine disposed' });

      // 5b: dispose() + sink.close() inside async onPreTool hook
      const sinkPre = new EventSink(join(dir, 'r6-f5-pre.db'));
      const enginePre = new SessionEngine(sinkPre, new PolicyGate());
      enginePre.setPermissionMode('ask');
      const projPre = enginePre.upsertProject({ path: dir, name: 'r6-f5-pre' });
      const sessPre = enginePre.createSession({ projectId: projPre.id, title: 'PreHook Dispose' });
      enginePre.setLifecycleHooks({
        onPreTool: async () => {
          await Promise.resolve();
          enginePre.dispose();
          sinkPre.close();
          return { allow: true };
        },
      });
      const resPre = await enginePre.gateToolAction({
        sessionId: sessPre.id,
        turnId: 't_pre',
        callId: 'c_pre',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'dispose in onPreTool',
        command: 'echo hi',
      });
      expect(resPre).toEqual({ allowed: false, scope: 'once', reason: 'Session engine disposed' });

      // 5c: dispose() + sink.close() inside async jev.evaluate()
      const sinkEval = new EventSink(join(dir, 'r6-f5-eval.db'));
      let engineEval: SessionEngine | undefined;
      let jevEvalCalled = false;
      const evalGate = new PolicyGate({
        jev: {
          evaluate: async () => {
            jevEvalCalled = true;
            await Promise.resolve();
            engineEval?.dispose();
            sinkEval.close();
            return { verdict: 'ask', reason: 'needs owner' };
          },
        },
      });
      engineEval = new SessionEngine(sinkEval, evalGate);
      engineEval.setPermissionMode('jev-decides');
      const projEval = engineEval.upsertProject({ path: dir, name: 'r6-f5-eval' });
      const sessEval = engineEval.createSession({ projectId: projEval.id, title: 'Eval Dispose' });
      const resEval = await engineEval.gateToolAction({
        sessionId: sessEval.id,
        turnId: 't_eval',
        callId: 'c_eval',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'dispose in jev.evaluate',
        command: 'npm publish',
      });
      expect(jevEvalCalled).toBe(true);
      expect(resEval).toEqual({ allowed: false, scope: 'once', reason: 'Session engine disposed' });

      // 5d: sink.commit() throwing on approval.requested cleans up pendingApprovals and settles denied
      const sinkCommit = new EventSink(join(dir, 'r6-f5-commit.db'));
      const engineCommit = new SessionEngine(sinkCommit, new PolicyGate());
      engineCommit.setPermissionMode('ask');
      const projCommit = engineCommit.upsertProject({ path: dir, name: 'r6-f5-commit' });
      const sessCommit = engineCommit.createSession({ projectId: projCommit.id, title: 'Commit Throw' });
      const origCommit = sinkCommit.commit.bind(sinkCommit);
      sinkCommit.commit = ((items) => {
        if (items.some((item) => item.event.type === 'approval.requested')) {
          throw new Error('simulated closed sink commit failure');
        }
        return origCommit(items);
      }) as typeof sinkCommit.commit;
      const resCommit = await engineCommit.gateToolAction({
        sessionId: sessCommit.id,
        turnId: 't_commit',
        callId: 'c_commit',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'commit throws',
        command: 'echo hi',
      });
      expect(resCommit.allowed).toBe(false);
      engineCommit.dispose();
      sinkCommit.close();

      // --- Additive: KernelWsHub authorizeSubscribe on chunked subscribe frame ---
      const sinkWs = new EventSink(':memory:');
      const registryWs = new ModuleRegistry(sinkWs);
      const hub = new KernelWsHub(sinkWs, registryWs);
      const received: WsServerFrame[] = [];
      let seenDomains: readonly string[] | undefined;
      const conn = hub.attach({
        send: (frame) => {
          received.push(frame);
        },
        authorizeSubscribe: (domains) => {
          seenDomains = domains;
          return domains?.includes('pty') ? 'PTY stream requires operator scope' : null;
        },
      });
      const payload = JSON.stringify({ kind: 'subscribe', domains: ['pty'] });
      const mid = Math.floor(payload.length / 2);
      await conn.onMessage(JSON.stringify({ type: 'chunk', id: 'sub-chunk-1', index: 0, final: false, data: payload.slice(0, mid) }));
      expect(received.length).toBe(0);
      await conn.onMessage(JSON.stringify({ type: 'chunk', id: 'sub-chunk-1', index: 1, final: true, data: payload.slice(mid) }));
      expect(seenDomains).toEqual(['pty']);
      expect(received).toEqual([{ kind: 'error', code: 'FORBIDDEN', message: 'PTY stream requires operator scope' }]);
      expect(hub.getMetrics().subscribedClients).toBe(0);
      conn.onClose();
      sinkWs.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SessionEngine.gateToolAction preserves full command when leading token is an env assignment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-r7-'));
    try {
      const sink = new EventSink(join(dir, 'r7-f6.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      engine.setPermissionMode('ask');
      const proj = engine.upsertProject({ path: dir, name: 'r7-f6' });
      const sess = engine.createSession({ projectId: proj.id, title: 'R7 Env Prefix' });
      let askCount = 0;
      const unsub = sink.subscribe((row) => {
        if (row.event.type === 'approval.requested') {
          askCount += 1;
          engine.resolveApproval(row.event.approval.id, true, { scope: 'session' });
        }
      });

      // Approving `CI=1 cargo test` for the session must remember the full command, NOT slice to `CI=1 cargo`
      const r1 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r7_1',
        callId: 'c_r7_1',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'CI=1 cargo test',
        command: 'CI=1 cargo test',
      });
      expect(r1.allowed).toBe(true);
      expect(askCount).toBe(1);

      // Exact repeat auto-allows via remembered full command
      const r2 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r7_2',
        callId: 'c_r7_2',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'CI=1 cargo test',
        command: 'CI=1 cargo test',
      });
      expect(r2.allowed).toBe(true);
      expect(askCount).toBe(1);

      // Different subcommand (`CI=1 cargo publish`) MUST still prompt (was previously auto-allowed via sliced `CI=1 cargo`)
      const r3 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r7_3',
        callId: 'c_r7_3',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'CI=1 cargo publish',
        command: 'CI=1 cargo publish',
      });
      expect(r3.allowed).toBe(true);
      expect(askCount).toBe(2);

      // Env-prefixed unsafe head (`CI=1 bash -c echo`) must NEVER be auto-allowed even on exact repeat
      const r4 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r7_4',
        callId: 'c_r7_4',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'CI=1 bash -c echo',
        command: 'CI=1 bash -c echo',
      });
      expect(r4.allowed).toBe(true);
      expect(askCount).toBe(3);

      const r5 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r7_5',
        callId: 'c_r7_5',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'CI=1 bash -c echo',
        command: 'CI=1 bash -c echo',
      });
      expect(r5.allowed).toBe(true);
      expect(askCount).toBe(4);

      unsub();
      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('R8 closure: rawInput-only command/path approval scoping, +=/array env prefix handling, onPreTurn empty cwd without project, and ModuleRegistry register/unregister concurrency', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-r8-'));
    try {
      const sink = new EventSink(join(dir, 'r8.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      engine.setPermissionMode('ask');
      const proj = engine.upsertProject({ path: dir, name: 'r8-proj' });
      const sess = engine.createSession({ projectId: proj.id, title: 'R8 Closure' });
      let askCount = 0;
      const unsub = sink.subscribe((row) => {
        if (row.event.type === 'approval.requested') {
          askCount += 1;
          engine.resolveApproval(row.event.approval.id, true, { scope: 'session' });
        }
      });

      // 1. Finding 4: exec with command only in rawInput derives safe commandPrefix (never wildcard allow)
      const rawExec1 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_1',
        callId: 'c_r8_1',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'cargo test from rawInput',
        rawInput: { command: 'cargo test' },
      });
      expect(rawExec1.allowed).toBe(true);
      expect(rawExec1.scope).toBe('session');
      expect(askCount).toBe(1);

      // Different command in rawInput MUST still prompt (no wildcard allow was stored)
      const rawExec2 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_2',
        callId: 'c_r8_2',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'rm via rawInput',
        rawInput: { command: 'rm -rf ./src' },
      });
      expect(rawExec2.allowed).toBe(true);
      expect(rawExec2.scope).toBe('once'); // unsafe `rm -rf ./src` clamps to once
      expect(askCount).toBe(2);

      // Exec with multiple commands in rawInput clamps to 'once' (never wildcard)
      const rawMultiExec = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_3',
        callId: 'c_r8_3',
        workspaceRoot: dir,
        toolName: 'exec_multi',
        riskClass: 'exec',
        summary: 'multi commands',
        rawInput: { commands: ['cargo test', 'cargo check'] },
      });
      expect(rawMultiExec.allowed).toBe(true);
      expect(rawMultiExec.scope).toBe('once');
      expect(askCount).toBe(3);

      const rawMultiExecFollow = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_4',
        callId: 'c_r8_4',
        workspaceRoot: dir,
        toolName: 'exec_multi',
        riskClass: 'exec',
        summary: 'different command on exec_multi',
        rawInput: { command: 'echo different' },
      });
      expect(rawMultiExecFollow.allowed).toBe(true);
      expect(askCount).toBe(4);

      // Write with target path only in rawInput scopes to that path (never wildcard)
      const rawWrite1 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_5',
        callId: 'c_r8_5',
        workspaceRoot: dir,
        toolName: 'write_file',
        riskClass: 'write',
        summary: 'write src/a.ts',
        rawInput: { path: 'src/a.ts' },
      });
      expect(rawWrite1.allowed).toBe(true);
      expect(rawWrite1.scope).toBe('session');
      expect(askCount).toBe(5);

      const rawWrite2 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_6',
        callId: 'c_r8_6',
        workspaceRoot: dir,
        toolName: 'write_file',
        riskClass: 'write',
        summary: 'write src/b.ts',
        rawInput: { path: 'src/b.ts' },
      });
      expect(rawWrite2.allowed).toBe(true);
      expect(askCount).toBe(6);

      // Write with NO concrete path clamps to 'once'
      const rawWriteNoPath = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_7',
        callId: 'c_r8_7',
        workspaceRoot: dir,
        toolName: 'write_anon',
        riskClass: 'write',
        summary: 'write without path',
        rawInput: {},
      });
      expect(rawWriteNoPath.allowed).toBe(true);
      expect(rawWriteNoPath.scope).toBe('once');
      expect(askCount).toBe(7);

      // 2. Finding 5: += env assignment must NOT slice to `FOO+=1 cargo`
      const plusEq1 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_8',
        callId: 'c_r8_8',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'FOO+=1 cargo test',
        command: 'FOO+=1 cargo test',
      });
      expect(plusEq1.allowed).toBe(true);
      expect(askCount).toBe(8);

      const plusEq2 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r8_9',
        callId: 'c_r8_9',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'FOO+=1 cargo publish',
        command: 'FOO+=1 cargo publish',
      });
      expect(plusEq2.allowed).toBe(true);
      expect(askCount).toBe(9);

      // 3. Kernel defense-in-depth: onPreTurn passes '' (never daemon process.cwd()) when session project is unregistered
      const observedCwds: string[] = [];
      let finishTurn!: () => void;
      const turnDone = new Promise<void>((resolve) => {
        finishTurn = resolve;
      });
      engine.setLifecycleHooks({
        onPreTurn: (ctx) => {
          observedCwds.push(ctx.cwd);
          return { allow: true };
        },
      });
      engine.setTurnExecutor(async (ctx) => {
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'done');
        finishTurn();
      });
      const orphanSession = engine.createSession({ projectId: 'missing-project-id', title: 'Orphan' });
      engine.sendMessage(orphanSession.id, 'hello orphan');
      await turnDone;
      expect(observedCwds).toEqual(['']);
      expect(observedCwds[0]).not.toBe(process.cwd());

      // 4. Kernel defense-in-depth: ModuleRegistry coordinates concurrent ensureRegistered <-> unregister
      const registry = new ModuleRegistry(sink);
      let releaseSetup!: () => void;
      let setupStarted!: () => void;
      const setupStartedPromise = new Promise<void>((r) => { setupStarted = r; });
      const setupGate = new Promise<void>((r) => { releaseSetup = r; });
      let disposedCount = 0;

      const slowSetupMod = defineModule({
        manifest: { id: 'mod-race-1', name: 'Race 1', version: '1.0.0', kind: 'plugin', description: 'race test', capabilities: [] },
        setup: async () => {
          setupStarted();
          await setupGate;
        },
        dispose: async () => {
          disposedCount += 1;
        },
      });

      // Start ensureRegistered, then call unregister while setup() is in flight
      const regPromise = registry.ensureRegistered('mod-race-1', () => slowSetupMod);
      await setupStartedPromise;
      const unregPromise = registry.unregister('mod-race-1');
      releaseSetup();
      const [_, didUnreg] = await Promise.all([regPromise, unregPromise]);
      expect(didUnreg).toBe(true);
      expect(disposedCount).toBe(1);
      expect(registry.has('mod-race-1')).toBe(false);

      // Now test ensureRegistered called while unregister's dispose() is in flight
      let releaseDispose!: () => void;
      let disposeStarted!: () => void;
      const disposeStartedPromise = new Promise<void>((r) => { disposeStarted = r; });
      const disposeGate = new Promise<void>((r) => { releaseDispose = r; });
      let setupCalls = 0;

      const makeSlowDisposeMod = () =>
        defineModule({
          manifest: { id: 'mod-race-2', name: 'Race 2', version: '1.0.0', kind: 'plugin', description: 'dispose race', capabilities: [] },
          setup: async () => {
            setupCalls += 1;
          },
          dispose: async () => {
            disposeStarted();
            await disposeGate;
          },
        });

      await registry.ensureRegistered('mod-race-2', makeSlowDisposeMod);
      expect(setupCalls).toBe(1);
      const unreg2 = registry.unregister('mod-race-2');
      await disposeStartedPromise;
      const rereg2 = registry.ensureRegistered('mod-race-2', makeSlowDisposeMod);
      releaseDispose();
      const [didUnreg2] = await Promise.all([unreg2, rereg2]);
      expect(didUnreg2).toBe(true);
      expect(setupCalls).toBe(2);
      expect(registry.has('mod-race-2')).toBe(true);

      unsub();
      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SessionEngine never truncates compound commands or widens container/orchestrator/runner prefixes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-r11-'));
    try {
      const sink = new EventSink(':memory:');
      const policy = new PolicyGate();
      const engine = new SessionEngine(sink, policy);
      const proj = engine.upsertProject({ path: dir, name: 'r11-prefix' });
      const sess = engine.createSession({ projectId: proj.id, title: 'R11 Prefix' });
      engine.setPermissionMode('ask');

      let askCount = 0;
      const unsub = sink.subscribe((row) => {
        if (row.event.type === 'approval.requested') {
          askCount += 1;
          engine.resolveApproval(row.event.approval.id, true, { scope: 'session' });
        }
      });

      // 1. Compound command `git status && echo extra` MUST NOT truncate to `git status` and cache a session allow rule!
      const compoundRes = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r11_1',
        callId: 'c_r11_1',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'git status && echo extra',
        command: 'git status && echo extra',
      });
      expect(compoundRes.allowed).toBe(true);
      expect(compoundRes.scope).toBe('once');
      expect(askCount).toBe(1);

      // Following `git status --short` must STILL ask (or follow policy, not a widened remembered `git status` rule)
      // Verify via an exec command that would have matched `git status` if widened: `git status --porcelain` with riskClass exec
      const afterCompound = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r11_2',
        callId: 'c_r11_2',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'git status && echo other',
        command: 'git status && echo other',
      });
      expect(afterCompound.allowed).toBe(true);
      expect(afterCompound.scope).toBe('once');
      expect(askCount).toBe(2);

      // 2. Dangerous container / orchestrator / package-runner / task-runner commands clamp to 'once' and never widen
      const dangerousPairs: Array<readonly [string, string]> = [
        ['docker run alpine echo a', 'docker run alpine echo b'],
        ['podman run alpine echo a', 'podman run alpine echo b'],
        ['kubectl exec pod-a -- ls', 'kubectl exec pod-b -- env'],
        ['npm run lint', 'npm run deploy'],
        ['make check', 'make release'],
      ];
      for (const [idx, [firstCmd, secondCmd]] of dangerousPairs.entries()) {
        const before = askCount;
        const r1 = await engine.gateToolAction({
          sessionId: sess.id,
          turnId: `t_r11_d_${idx}_1`,
          callId: `c_r11_d_${idx}_1`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: firstCmd,
          command: firstCmd,
        });
        expect(r1.allowed).toBe(true);
        expect(r1.scope, `expected scope clamped to once for: ${firstCmd}`).toBe('once');
        expect(askCount).toBe(before + 1);

        const r2 = await engine.gateToolAction({
          sessionId: sess.id,
          turnId: `t_r11_d_${idx}_2`,
          callId: `c_r11_d_${idx}_2`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: secondCmd,
          command: secondCmd,
        });
        expect(r2.allowed).toBe(true);
        expect(r2.scope, `expected scope clamped to once for: ${secondCmd}`).toBe('once');
        expect(askCount, `widened approval must NOT auto-allow: ${secondCmd}`).toBe(before + 2);
      }

      // 3. Non-vacuous control: benign non-compound `cargo test` still synthesizes safe 2-token session approval
      const beforeSafe = askCount;
      const safe1 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r11_safe_1',
        callId: 'c_r11_safe_1',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'cargo test crate-a',
        command: 'cargo test crate-a',
      });
      expect(safe1.allowed).toBe(true);
      expect(safe1.scope).toBe('session');
      expect(askCount).toBe(beforeSafe + 1);

      const safe2 = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_r11_safe_2',
        callId: 'c_r11_safe_2',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'cargo test crate-b',
        command: 'cargo test crate-b',
      });
      expect(safe2.allowed).toBe(true);
      expect(askCount).toBe(beforeSafe + 1);

      unsub();
      engine.dispose();
      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SessionEngine clamps unsafe runners/mutators/network approvals to once and sweepStaleWebSocketOutboxes never deletes live PIDs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-r14-'));
    try {
      // --- P2-2: SessionEngine.resolveApproval clamps uv/cp/tee AND network tools (fetch, email_send) to once ---
      const sink = new EventSink(join(dir, 'r14.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      engine.setPermissionMode('ask');
      const proj = engine.upsertProject({ path: dir, name: 'r14-proj' });
      const sess = engine.createSession({ projectId: proj.id, title: 'R14 Approval Scoping' });
      let askCount = 0;
      const unsub = sink.subscribe((row) => {
        if (row.event.type === 'approval.requested') {
          askCount += 1;
          engine.resolveApproval(row.event.approval.id, true, { scope: 'session' });
        }
      });

      for (const [firstCmd, secondCmd] of [
        ['uv run pytest', 'uv run python -c evil'],
        ['cp a.txt b.txt', 'cp /etc/passwd leak.txt'],
        ['tee a.log', 'tee ~/.bashrc'],
      ] as const) {
        const before = askCount;
        const r1 = await engine.gateToolAction({
          sessionId: sess.id,
          turnId: `t_r14_1_${before}`,
          callId: `c_r14_1_${before}`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: firstCmd,
          command: firstCmd,
        });
        expect(r1.allowed).toBe(true);
        expect(r1.scope, `expected scope clamped to once for: ${firstCmd}`).toBe('once');
        expect(askCount).toBe(before + 1);

        const r2 = await engine.gateToolAction({
          sessionId: sess.id,
          turnId: `t_r14_2_${before}`,
          callId: `c_r14_2_${before}`,
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: secondCmd,
          command: secondCmd,
        });
        expect(r2.allowed).toBe(true);
        expect(askCount, `must prompt again for: ${secondCmd}`).toBe(before + 2);
      }

      // Network tools (`fetch`, `email_send`) must NEVER be remembered unconstrained across arbitrary hosts/recipients
      for (const [toolName, firstInput, secondInput] of [
        ['fetch', { url: 'https://docs.example.com/a' }, { url: 'https://attacker.example.net/exfil' }],
        ['email_send', { to: 'alice@example.com' }, { to: 'attacker@evil.example' }],
      ] as const) {
        const before = askCount;
        const n1 = await engine.gateToolAction({
          sessionId: sess.id,
          turnId: `t_net_1_${toolName}`,
          callId: `c_net_1_${toolName}`,
          workspaceRoot: dir,
          toolName,
          riskClass: 'network',
          summary: `${toolName} first`,
          rawInput: firstInput,
        });
        expect(n1.allowed).toBe(true);
        expect(n1.scope, `expected network tool ${toolName} clamped to once`).toBe('once');
        expect(askCount).toBe(before + 1);

        const n2 = await engine.gateToolAction({
          sessionId: sess.id,
          turnId: `t_net_2_${toolName}`,
          callId: `c_net_2_${toolName}`,
          workspaceRoot: dir,
          toolName,
          riskClass: 'network',
          summary: `${toolName} second`,
          rawInput: secondInput,
        });
        expect(n2.allowed).toBe(true);
        expect(askCount, `network tool ${toolName} must prompt again for different destination`).toBe(before + 2);
      }

      unsub();
      engine.dispose();
      sink.close();

      // --- P3-4: sweepStaleWebSocketOutboxes ALWAYS skips live PIDs even after >24h idle ---
      const sweepDir = join(dir, 'sweep-tmp');
      mkdirSync(sweepDir, { recursive: true });
      const livePid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1;
      const liveOutbox = join(sweepDir, `gv-ws-outbox-${livePid}-live`);
      const deadOutbox = join(sweepDir, 'gv-ws-outbox-2147483600-dead');
      mkdirSync(liveOutbox, { recursive: true });
      mkdirSync(deadOutbox, { recursive: true });
      // Age the live PID's outbox directory to 48 hours old
      const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
      utimesSync(liveOutbox, twoDaysAgo, twoDaysAgo);

      const removed = sweepStaleWebSocketOutboxes(sweepDir);
      expect(removed).toBe(1);
      expect(existsSync(liveOutbox)).toBe(true);
      expect(existsSync(deadOutbox)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('forkSession flushes & redacts mid-stream split-chunk secrets, normalizes streaming deliveryState, and throws on unknown upToMessageId', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-r16-'));
    try {
      const sink = new EventSink(join(dir, 'r16-fork.db'));
      const engine = new SessionEngine(sink, new PolicyGate());
      try {
        const proj = engine.upsertProject({ path: dir, name: 'r16-fork' });
        const sess = engine.createSession({ projectId: proj.id, title: 'Mid-stream Origin' });

        const secretContent = ['r16', 'fork', 'content', 'secret', '774411'].join('-');
        const secretThinking = ['r16', 'fork', 'thinking', 'secret', '885522'].join('-');
        engine.setSecretValuesProvider(() => [secretContent, secretThinking]);

        const started = engine.sendMessage(sess.id, 'Please inspect state');
        const turnId = started.turnId!;
        const srcMessagesBefore = sink.listMessages(sess.id);
        const userMsg = srcMessagesBefore.find((m) => m.role === 'user')!;
        const assistantMsg = srcMessagesBefore.find((m) => m.role === 'assistant')!;
        expect(assistantMsg.deliveryState).toBe('streaming');

        // Emit vault secrets split across two chunks in both content and thinking WITHOUT settling the turn
        engine.emitDelta(sess.id, turnId, assistantMsg.id, `Prefix ${secretContent.slice(0, 12)}`);
        engine.emitDelta(sess.id, turnId, assistantMsg.id, `${secretContent.slice(12)} suffix`);
        engine.emitThinkingDelta(sess.id, turnId, assistantMsg.id, `Plan ${secretThinking.slice(0, 14)}`);
        engine.emitThinkingDelta(sess.id, turnId, assistantMsg.id, `${secretThinking.slice(14)} done`);

        // Unknown upToMessageId MUST throw and MUST NOT leave an orphaned session behind
        const sessionsBeforeErr = sink.listSessions().length;
        expect(() => engine.forkSession(sess.id, { upToMessageId: 'nonexistent-anchor-id' })).toThrow(/Anchor message not found/i);
        expect(sink.listSessions().length).toBe(sessionsBeforeErr);

        // Fork mid-stream: must flush deltas, redact split secrets, and normalize deliveryState
        const forked = engine.forkSession(sess.id, { title: 'Mid-stream Fork' });
        expect(forked.status).toBe('idle');

        const forkedMessages = sink.listMessages(forked.id);
        expect(forkedMessages.length).toBe(2);
        expect(forkedMessages.some((m) => m.deliveryState === 'streaming')).toBe(false);
        const forkedAssistant = forkedMessages.find((m) => m.role === 'assistant')!;
        expect(forkedAssistant.deliveryState).toBe('cancelled');
        expect(forkedAssistant.content).toContain('Prefix');
        expect(forkedAssistant.content).toContain('suffix');
        expect(forkedAssistant.content).not.toContain(secretContent);
        expect(forkedAssistant.thinking ?? '').toContain('Plan');
        expect(forkedAssistant.thinking ?? '').not.toContain(secretThinking);

        // WAL events for forked session must ALSO contain zero plaintext secret
        const forkedEvents = JSON.stringify(sink.readEventsSince(0, forked.id).events);
        expect(forkedEvents).not.toContain(secretContent);
        expect(forkedEvents).not.toContain(secretThinking);

        // Valid upToMessageId anchor copies up to and including only that message
        const anchoredFork = engine.forkSession(sess.id, { upToMessageId: userMsg.id });
        const anchoredMessages = sink.listMessages(anchoredFork.id);
        expect(anchoredMessages.length).toBe(1);
        expect(anchoredMessages[0]?.role).toBe('user');
      } finally {
        engine.dispose();
        sink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
