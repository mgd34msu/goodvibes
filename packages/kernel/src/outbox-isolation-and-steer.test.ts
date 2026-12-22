import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, test } from 'bun:test';
import { PolicyGate } from '@goodvibes/policy';
import { EventSink } from './event-sink.ts';
import { SessionEngine } from './session-engine.ts';

describe('SessionEngine outbox ALS isolation and steer explicitOwnerTurn', () => {
  test('drainOutbox detaches run_turn execution from caller AsyncLocalStorage context', async () => {
    const sink = new EventSink(':memory:');
    const policy = new PolicyGate();
    const engine = new SessionEngine(sink, policy);
    const callerAls = new AsyncLocalStorage<{ readonly tag: string }>();

    try {
      const project = engine.upsertProject({ name: 'Test', path: '/tmp/test-als' });
      const sessA = engine.createSession({ projectId: project.id, title: 'Session A' });
      const sessB = engine.createSession({ projectId: project.id, title: 'Session B' });

      const observedTags = new Map<string, string | undefined>();
      let bothDoneResolve!: () => void;
      const bothDone = new Promise<void>((resolve) => {
        bothDoneResolve = resolve;
      });

      engine.setTurnExecutor(async (ctx) => {
        observedTags.set(ctx.session.id, callerAls.getStore()?.tag);
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `ok:${ctx.session.id}`);
        if (observedTags.size === 2) {
          bothDoneResolve();
        }
      });

      // Trigger sendMessage for sessA from inside an active ALS frame (simulating workflowCallStack / requestPrincipalStorage)
      callerAls.run({ tag: 'workflow-frame-1' }, () => {
        engine.sendMessage(sessA.id, 'from workflow step', { explicitOwnerTurn: false });
        engine.sendMessage(sessB.id, 'unrelated session turn');
      });

      await bothDone;
      expect(observedTags.get(sessA.id)).toBeUndefined();
      expect(observedTags.get(sessB.id)).toBeUndefined();
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('steerMessage threads explicitOwnerTurn option into started idle turns', async () => {
    const sink = new EventSink(':memory:');
    const policy = new PolicyGate();
    const engine = new SessionEngine(sink, policy);

    try {
      const project = engine.upsertProject({ name: 'Test', path: '/tmp/test-steer' });
      const peerSess = engine.createSession({ projectId: project.id, title: 'Peer Steer' });
      const ownerSess = engine.createSession({ projectId: project.id, title: 'Owner Steer' });

      const seenExplicitOwner = new Map<string, boolean>();
      let doneResolve!: () => void;
      const done = new Promise<void>((resolve) => {
        doneResolve = resolve;
      });

      engine.setTurnExecutor(async (ctx) => {
        seenExplicitOwner.set(ctx.session.id, ctx.explicitOwnerTurn);
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'done');
        if (seenExplicitOwner.size === 2) {
          doneResolve();
        }
      });

      engine.steerMessage(peerSess.id, 'peer steer prompt', undefined, { explicitOwnerTurn: false });
      engine.steerMessage(ownerSess.id, 'owner steer prompt');

      await done;
      expect(seenExplicitOwner.get(peerSess.id)).toBe(false);
      expect(seenExplicitOwner.get(ownerSess.id)).toBe(true);
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('does NOT rerun turn on transient provider error after a tool has already executed, while still retrying pre-tool transient errors', async () => {
    const sink = new EventSink(':memory:');
    const policy = new PolicyGate();
    const engine = new SessionEngine(sink, policy);
    engine.configureOutboxWorker({ retryBaseMs: 0, retryMaxMs: 0 });

    try {
      const project = engine.upsertProject({ name: 'Test', path: '/tmp/test-tool-retry' });
      const sessNoTool = engine.createSession({ projectId: project.id, title: 'Retry Pre-Tool' });
      const sessWithTool = engine.createSession({ projectId: project.id, title: 'No Retry Post-Tool' });

      let preToolAttempts = 0;
      let postToolAttempts = 0;
      let preToolSettled!: () => void;
      const preToolDone = new Promise<void>((resolve) => { preToolSettled = resolve; });
      let postToolSettled!: () => void;
      const postToolDone = new Promise<void>((resolve) => { postToolSettled = resolve; });

      const unsub = sink.subscribe((env) => {
        if (env.sessionId === sessNoTool.id && env.event.type === 'turn.completed') {
          preToolSettled();
        }
        if (env.sessionId === sessWithTool.id && env.event.type === 'turn.failed') {
          postToolSettled();
        }
      });

      try {
        engine.setTurnExecutor(async (ctx) => {
          const transient = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', retryable: true });
          if (ctx.session.id === sessNoTool.id) {
            preToolAttempts += 1;
            if (preToolAttempts === 1) {
              throw transient;
            }
            engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'recovered cleanly');
            return;
          }
          postToolAttempts += 1;
          engine.emitToolCall(ctx.session.id, ctx.turnId, {
            callId: 'call_1',
            toolName: 'exec',
            label: 'Run side-effect command',
            status: 'running',
            startedAt: Date.now(),
          });
          await engine.emitToolResultWithHooks(ctx.session.id, ctx.turnId, 'call_1', 'done', 'ok');
          throw transient;
        });

        engine.sendMessage(sessNoTool.id, 'retry before tool');
        engine.sendMessage(sessWithTool.id, 'do not repeat tool side effects');

        await Promise.all([preToolDone, postToolDone]);

        expect(preToolAttempts).toBe(2);
        expect(postToolAttempts).toBe(1);
        expect(sink.getSession(sessNoTool.id)?.status).toBe('idle');
        expect(sink.getSession(sessWithTool.id)?.status).toBe('idle');
        const failedMsg = sink.listMessages(sessWithTool.id).findLast((m) => m.role === 'assistant');
        expect(failedMsg?.deliveryState).toBe('failed');
        expect(engine.listDeadLetterOutbox(10).some((r) => r.sessionId === sessWithTool.id)).toBe(true);
      } finally {
        unsub();
      }
    } finally {
      engine.dispose();
      sink.close();
    }
  });
});
