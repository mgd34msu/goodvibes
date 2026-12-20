import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventSink } from './event-sink.ts';
import { SessionEngine } from './session-engine.ts';

describe('SessionEngine streaming secret redaction', () => {
  test('never leaks chunk-split exact or issuer secrets to live subscribers on emitDelta or emitThinkingDelta, and flushes benign tails on turn completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-stream-redact-'));
    const sink = new EventSink(join(dir, 'events.db'));
    const engine = new SessionEngine(sink);
    try {
      const exactSecret = ['live', 'stream', 'vault', 'secret', '99112233'].join('-');
      const ghToken = ['ghp_', 'q'.repeat(36)].join('');
      const skToken = ['sk-ant-', 'r'.repeat(28)].join('');
      const card = ['4111', '1111', '1111', '1111'].join('-');
      engine.setSecretValuesProvider(() => [exactSecret]);

      const proj = engine.upsertProject({ path: dir, name: 'stream-redaction' });
      const sess = engine.createSession({ projectId: proj.id, title: 'Live Redaction' });

      const liveDeltas: string[] = [];
      const liveThinking: string[] = [];
      const unsub = sink.subscribeLiveDelta((env) => {
        if (env.event.type === 'turn.delta') liveDeltas.push(env.event.delta);
        if (env.event.type === 'turn.thinking_delta') liveThinking.push(env.event.delta);
      });

      let resolveDone!: () => void;
      const done = new Promise<void>((r) => { resolveDone = r; });
      engine.setTurnExecutor(async (ctx) => {
        // Stream exact secret, GitHub token, sk-ant- key, Luhn card, and a trailing partial benign token ("sk") split across tiny chunks
        const contentPayload = `Start ${exactSecret} mid ${ghToken} card ${card} tail sk`;
        for (let i = 0; i < contentPayload.length; i += 3) {
          engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, contentPayload.slice(i, i + 3));
        }
        const thinkingPayload = `Check ${skToken} and ${exactSecret} end gh`;
        for (let i = 0; i < thinkingPayload.length; i += 4) {
          engine.emitThinkingDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, thinkingPayload.slice(i, i + 4));
        }
        // Return without calling settleTurnCompleted directly so runEffectRow flushes scrubbers before settling
        resolveDone();
      });

      const unsubDone = sink.subscribe((env) => {
        if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
          unsubDone();
        }
      });

      const completionPromise = new Promise<string>((resolve) => {
        const stop = sink.subscribe((env) => {
          if (env.sessionId === sess.id && env.event.type === 'turn.completed') {
            stop();
            resolve(env.event.content);
          }
        });
      });

      engine.sendMessage(sess.id, 'stream secret test');
      await done;
      const finalContent = await completionPromise;
      unsub();

      // Zero raw secret chunks EVER reached live subscribers!
      const joinedLive = liveDeltas.join('');
      const joinedThinking = liveThinking.join('');
      for (const chunk of liveDeltas) {
        expect(chunk).not.toContain(exactSecret.slice(0, 6));
        expect(chunk).not.toContain('ghp_');
        expect(chunk).not.toContain('qqqqqq');
        expect(chunk).not.toContain('4111-1111');
      }
      for (const chunk of liveThinking) {
        expect(chunk).not.toContain('sk-ant-');
        expect(chunk).not.toContain('rrrrrr');
        expect(chunk).not.toContain(exactSecret.slice(0, 6));
      }

      // Complete redacted output including benign trailing prefix ("tail sk" and "end gh") preserved on flush!
      expect(joinedLive).toBe('Start [REDACTED] mid [REDACTED_GITHUB_TOKEN] card [REDACTED_CARD] tail sk');
      expect(finalContent).toBe('Start [REDACTED] mid [REDACTED_GITHUB_TOKEN] card [REDACTED_CARD] tail sk');
      expect(joinedThinking).toBe('Check [REDACTED_API_KEY] and [REDACTED] end gh');

      // Persisted WAL events and message row also contain zero raw secret fragments
      const storedMsg = sink.listMessages(sess.id).find((m) => m.role === 'assistant');
      expect(storedMsg?.content).toBe(finalContent);
      expect(storedMsg?.thinking).toBe(joinedThinking);
      const rawEvents = sink.db.query<{ payload_json: string }, [string]>(
        'SELECT payload_json FROM events WHERE session_id = ?',
      ).all(sess.id).map((r) => r.payload_json).join('\n');
      expect(rawEvents).not.toContain(exactSecret.slice(0, 6));
      expect(rawEvents).not.toContain('ghp_');
      expect(rawEvents).not.toContain('sk-ant-');
      expect(rawEvents).not.toContain('4111-1111');
    } finally {
      engine.dispose();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('flushes buffered benign tails on settleTurnCancelled and settleTurnFailed without leaking partial secrets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-stream-settle-'));
    const sink = new EventSink(join(dir, 'events.db'));
    const engine = new SessionEngine(sink);
    try {
      const exactSecret = ['cancel', 'fail', 'secret', '44556677'].join('-');
      engine.setSecretValuesProvider(() => [exactSecret]);

      const proj = engine.upsertProject({ path: dir, name: 'stream-settle' });

      // 1. Cancelled turn flushes benign held-back prefix ("sk") while keeping split secret scrubbed
      const cancelSess = engine.createSession({ projectId: proj.id, title: 'Cancel Flush' });
      const liveCancel: string[] = [];
      const unsubCancel = sink.subscribeLiveDelta((env) => {
        if (env.sessionId === cancelSess.id && env.event.type === 'turn.delta') {
          liveCancel.push(env.event.delta);
        }
      });
      const cStart = engine.sendMessage(cancelSess.id, 'cancel me');
      const cAsst = sink.listMessages(cancelSess.id).find((m) => m.role === 'assistant')!;
      engine.emitDelta(cancelSess.id, cStart.turnId!, cAsst.id, `pre ${exactSecret.slice(0, 8)}`);
      engine.emitDelta(cancelSess.id, cStart.turnId!, cAsst.id, `${exactSecret.slice(8)} end sk`);
      sink.flushLiveDeltas();
      // "sk" is still held back until settle
      expect(liveCancel.join('')).toBe('pre [REDACTED] end ');
      engine.settleTurnCancelled(cancelSess.id, cStart.turnId!, cAsst.id, 'pre [REDACTED] end sk');
      unsubCancel();
      expect(liveCancel.join('')).toBe('pre [REDACTED] end sk');

      // 2. Failed turn flushes benign held-back prefix ("ey") and cleans up scrubber entry
      const failSess = engine.createSession({ projectId: proj.id, title: 'Fail Flush' });
      const liveFail: string[] = [];
      const unsubFail = sink.subscribeLiveDelta((env) => {
        if (env.sessionId === failSess.id && env.event.type === 'turn.delta') {
          liveFail.push(env.event.delta);
        }
      });
      const fStart = engine.sendMessage(failSess.id, 'fail me');
      const fAsst = sink.listMessages(failSess.id).find((m) => m.role === 'assistant')!;
      engine.emitDelta(failSess.id, fStart.turnId!, fAsst.id, 'partial ey');
      expect(liveFail.join('')).toBe('partial ');
      engine.settleTurnFailed(failSess.id, fStart.turnId!, fAsst.id, `boom ${exactSecret}`);
      unsubFail();
      expect(liveFail.join('')).toBe('partial ey');
      const failedEv = sink.readEventsSince(0, failSess.id).events.find((e) => e.event.type === 'turn.failed');
      expect(failedEv?.event.type === 'turn.failed' ? failedEv.event.error : '').toBe('boom [REDACTED]');
    } finally {
      engine.dispose();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
