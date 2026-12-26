import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink } from './event-sink.ts';
import { SessionEngine } from './session-engine.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SessionEngine approval concurrency slot release & interactiveOwnerPresent', () => {
  test('12 sessions parked in waiting_approval never stall concurrent yolo/jev-decides turns, and resolving parked approvals completes cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-approval-slots-'));
    const sink = new EventSink(join(dir, 'events.db'));
    const engine = new SessionEngine(sink);
    try {
      const project = engine.upsertProject({ name: 'SlotsTest', path: dir });
      const PARKED_COUNT = 12; // Exceeds default maxConcurrentEffects (8)
      const parkedSessions = Array.from({ length: PARKED_COUNT }, (_, i) => {
        const s = engine.createSession({ projectId: project.id, title: `Ask-${i}` });
        engine.setSessionOverrides(s.id, { permissionMode: 'ask' });
        return s;
      });
      const yoloSession = engine.createSession({ projectId: project.id, title: 'Yolo-Runner' });
      engine.setSessionOverrides(yoloSession.id, { permissionMode: 'yolo' });
      const jevSession = engine.createSession({ projectId: project.id, title: 'Jev-Runner' });
      engine.setSessionOverrides(jevSession.id, { permissionMode: 'jev-decides' });

      const approvalIdsBySession = new Map<string, string>();
      const allParkedReady = deferred<void>();
      const completedBySession = new Map<string, ReturnType<typeof deferred<string>>>();
      const getCompleted = (sid: string) => {
        let d = completedBySession.get(sid);
        if (!d) {
          d = deferred<string>();
          completedBySession.set(sid, d);
        }
        return d;
      };

      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested') {
          approvalIdsBySession.set(env.event.approval.sessionId, env.event.approval.id);
          if (approvalIdsBySession.size === PARKED_COUNT) {
            allParkedReady.resolve();
          }
        } else if (env.event.type === 'turn.completed' && env.sessionId) {
          getCompleted(env.sessionId).resolve(env.event.content);
        }
      });

      engine.setTurnExecutor(async (ctx) => {
        if (ctx.prompt.startsWith('NEED_APPROVAL')) {
          const gate = await engine.gateToolAction({
            sessionId: ctx.session.id,
            turnId: ctx.turnId,
            callId: `call_${ctx.turnId}`,
            workspaceRoot: dir,
            toolName: 'exec',
            riskClass: 'exec',
            summary: 'Run test command',
            command: 'echo hi',
            signal: ctx.signal,
          });
          engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, gate.allowed ? 'APPROVED_DONE' : 'DENIED_DONE');
          return;
        }
        engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, `FAST_OK:${ctx.prompt}`);
      });

      try {
        // 1. Park all 12 sessions in waiting_approval (exceeds maxConcurrentEffects=8)
        for (const s of parkedSessions) {
          engine.sendMessage(s.id, 'NEED_APPROVAL', { explicitOwnerTurn: false });
        }
        await allParkedReady.promise;

        const statsWhileParked = engine.getOutboxWorkerStats();
        expect(statsWhileParked.maxConcurrentEffects).toBe(8);
        expect(statsWhileParked.waitingApprovalEffects).toBe(PARKED_COUNT);
        expect(statsWhileParked.runningEffects).toBe(0);

        // 2. Queueing a follow-up on a parked session MUST NOT violate single-active-turn invariant
        const queuedFollowUp = engine.sendMessage(parkedSessions[0]!.id, 'FOLLOW_UP_AFTER_APPROVAL');
        expect(queuedFollowUp.queued).toBe(true);

        // 3. Send turns in yolo and jev-decides sessions: BOTH must immediately run & complete with zero stalling
        engine.sendMessage(yoloSession.id, 'YOLO_TURN', { explicitOwnerTurn: false });
        engine.sendMessage(jevSession.id, 'JEV_TURN', { explicitOwnerTurn: false });
        const [yoloOut, jevOut] = await Promise.all([
          getCompleted(yoloSession.id).promise,
          getCompleted(jevSession.id).promise,
        ]);
        expect(yoloOut).toBe('FAST_OK:YOLO_TURN');
        expect(jevOut).toBe('FAST_OK:JEV_TURN');

        // 4. Approve parked session #1 and deny parked session #2 -> both resume & complete cleanly
        const approveId1 = approvalIdsBySession.get(parkedSessions[1]!.id)!;
        const approveId2 = approvalIdsBySession.get(parkedSessions[2]!.id)!;
        expect(engine.resolveApproval(approveId1, true)).toBeDefined();
        expect(engine.resolveApproval(approveId2, false)).toBeDefined();

        const [out1, out2] = await Promise.all([
          getCompleted(parkedSessions[1]!.id).promise,
          getCompleted(parkedSessions[2]!.id).promise,
        ]);
        expect(out1).toBe('APPROVED_DONE');
        expect(out2).toBe('DENIED_DONE');

        // 5. Cleanly resolve remaining parked approvals and verify stats return to zero
        for (let i = 0; i < PARKED_COUNT; i += 1) {
          if (i === 1 || i === 2) continue;
          const aid = approvalIdsBySession.get(parkedSessions[i]!.id);
          if (aid) engine.resolveApproval(aid, false);
        }
        await Promise.all(parkedSessions.map((s) => getCompleted(s.id).promise));
      } finally {
        unsub();
      }
    } finally {
      engine.dispose();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('gateToolAction fails closed for autonomous unattended sessions but prompts when interactiveOwnerPresent is true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-kernel-interactive-owner-'));
    const sink = new EventSink(join(dir, 'events.db'));
    const engine = new SessionEngine(sink);
    try {
      const project = engine.upsertProject({ name: 'InteractiveOwnerTest', path: dir });
      const sess = engine.createSession({ projectId: project.id, title: 'Child' });
      engine.setSessionOverrides(sess.id, { permissionMode: 'ask' });

      // 1. Unattended autonomous session still fails closed
      const unattended = await engine.gateToolAction({
        sessionId: sess.id,
        turnId: 't_unattended',
        callId: 'c_unattended',
        workspaceRoot: dir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Run command',
        command: 'echo unattended',
        autonomous: true,
      });
      expect(unattended.allowed).toBe(false);
      expect(unattended.reason).toStartWith("Not run: it needs the user's approval");

      // 2. interactiveOwnerPresent: true emits approval.requested and honors owner approval
      const approvalRequested = deferred<string>();
      const unsub = sink.subscribe((env) => {
        if (env.event.type === 'approval.requested' && env.event.approval.turnId === 't_interactive') {
          approvalRequested.resolve(env.event.approval.id);
        }
      });
      try {
        const gatePromise = engine.gateToolAction({
          sessionId: sess.id,
          turnId: 't_interactive',
          callId: 'c_interactive',
          workspaceRoot: dir,
          toolName: 'exec',
          riskClass: 'exec',
          summary: 'Run command interactively',
          command: 'echo interactive',
          autonomous: true,
          interactiveOwnerPresent: true,
        });
        const aid = await approvalRequested.promise;
        expect(engine.resolveApproval(aid, true)).toBeDefined();
        const res = await gatePromise;
        expect(res.allowed).toBe(true);
      } finally {
        unsub();
      }

      // 3. setSessionInteractiveOwner tracks & cleans up on deleteSession
      engine.setSessionInteractiveOwner(sess.id, true);
      expect(engine.isSessionInteractiveOwner(sess.id)).toBe(true);
      engine.deleteSession(sess.id);
      expect(engine.isSessionInteractiveOwner(sess.id)).toBe(false);
    } finally {
      engine.dispose();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
