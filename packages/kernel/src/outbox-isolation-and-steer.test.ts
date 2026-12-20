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
});
