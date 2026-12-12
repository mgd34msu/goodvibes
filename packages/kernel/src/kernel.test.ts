import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { defineModule, type WsServerFrame } from '@goodvibes/contracts';
import { PolicyGate, type AutonomyResolutionOptions } from '@goodvibes/policy';
import { EventSink, KernelWsHub, ModuleRegistry, SessionEngine } from './index.ts';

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
      engine.setPermissionMode('yolo');
      const proj = engine.upsertProject({ name: 'p', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Reach Test' });

      // 1. Product-reach action asks owner even in YOLO mode, and resolving with scope='always' clamps to 'once' and never remembers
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
      const policy = new PolicyGate();
      const engine = new SessionEngine(sink, policy);
      const proj = engine.upsertProject({ name: 'auto-demo', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Auto Session' });

      // Stub System One port that approves bounded autonomousDisposition calls (`disposition=proceed`, `refuse=no`)
      const stubAutoPort: NonNullable<AutonomyResolutionOptions['port']> = {
        model: 'stub-auto',
        async ask(req) {
          const answers: Record<string, unknown> = {};
          for (const [k, q] of Object.entries(req.questions)) {
            if (q.type === 'choice') {
              answers[k] = { type: 'choice', choice: 'proceed', confidence: 0.96, probabilities: { proceed: 0.96, ask_owner: 0.02, refuse: 0.02 } };
            } else {
              answers[k] = { type: 'noul', noul: 0.02 };
            }
          }
          return { model: 'stub-auto', answers, usage: { input_tokens: 10, output_tokens: 2 } } as never;
        },
      };
      engine.setJudgmentPortProvider(() => stubAutoPort);

      // 1. In `autonomy.level === 'high'` (mode `jev-decides`), bounded non-hardBoundary ask auto-approves via resolveAutonomousAction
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

      sink.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
