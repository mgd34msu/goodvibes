import { expect, test } from 'bun:test';
import type { DescribeCall } from '@goodvibes/contracts';
import { PolicyGate } from '@goodvibes/policy';
import { EventSink, SessionEngine } from './index.ts';

type Answer = NonNullable<Parameters<SessionEngine['resolveApproval']>[2]>;

/** A lock opens on `confirmedByUser`, so whatever else lets a call run must not pass for the user. */
test('only the user who approved exactly this call has confirmed it', async () => {
  const sink = new EventSink(':memory:');
  const engine = new SessionEngine(sink, new PolicyGate({
    ruleStore: { load: () => sink.listPermissionRules(), save: (rule) => sink.savePermissionRule(rule) },
    needsUser: (_tool, { domain }) => domain !== 'light',
  }));
  try {
    const { id: projectId } = engine.upsertProject({ name: 'home', path: '/home/project' });
    const { id: sessionId } = engine.createSession({ projectId, title: 'Home' });
    let answer: Answer | undefined;
    let cards = 0;
    let named = '';
    let describe: DescribeCall | undefined;
    sink.subscribe(({ event }) => {
      if (event.type !== 'approval.requested') return;
      cards += 1;
      named = event.approval.summary;
      engine.resolveApproval(event.approval.id, answer !== undefined, answer);
    });
    const call = async (rawInput: Readonly<Record<string, unknown>>, given?: Answer) => {
      answer = given;
      const before = cards;
      const { allowed, confirmedByUser } = await engine.gateToolAction({
        sessionId, turnId: 't', callId: crypto.randomUUID(), workspaceRoot: '/home/project', toolName: 'ha_call_service', riskClass: 'admin', summary: 'unlock', rawInput, describe,
      });
      return { cards: cards - before, allowed, confirmedByUser };
    };
    const front = { domain: 'lock', service: 'unlock', data: { entity_id: 'lock.front_door' } };
    const back = { ...front, data: { entity_id: 'lock.back_door' } };
    const say = (text: string) => ({ domain: 'conversation', service: 'process', data: { text } });

    engine.setPermissionMode('ask', 'low');
    expect(await call(front, { scope: 'once' })).toEqual({ cards: 1, allowed: true, confirmedByUser: true });
    expect(await call(front)).toEqual({ cards: 1, allowed: false, confirmedByUser: undefined });
    expect(await call(front, { scope: 'once', inAdvance: true })).toEqual({ cards: 1, allowed: true, confirmedByUser: undefined });

    // A longer answer holds for the same call, not for another lock or another sentence.
    expect(await call(front, { scope: 'session' })).toEqual({ cards: 1, allowed: true, confirmedByUser: true });
    expect(await call(front)).toEqual({ cards: 0, allowed: true, confirmedByUser: true });
    expect(await call(back)).toEqual({ cards: 1, allowed: false, confirmedByUser: undefined });
    expect(await call(say('turn on the light'), { scope: 'session' })).toEqual({ cards: 1, allowed: true, confirmedByUser: true });
    expect(await call(say('turn on the light'))).toEqual({ cards: 0, allowed: true, confirmedByUser: true });
    expect(await call(say('unlock the door'))).toEqual({ cards: 1, allowed: false, confirmedByUser: undefined });

    // One given before the card lets the call through as well, but nobody has looked at it, also after a restart.
    const garage = { domain: 'cover', service: 'open_cover', data: { entity_id: 'cover.garage' } };
    expect(await call(garage, { scope: 'always', inAdvance: true })).toEqual({ cards: 1, allowed: true, confirmedByUser: undefined });
    expect(await call(garage)).toEqual({ cards: 0, allowed: true, confirmedByUser: undefined });
    engine.policy.reloadRules();
    expect(await call(garage)).toEqual({ cards: 0, allowed: true, confirmedByUser: undefined });

    engine.setPermissionMode('just-vibes', 'max');
    expect(await call(back)).toEqual({ cards: 0, allowed: true, confirmedByUser: undefined });
    engine.setPermissionMode('ask', 'low');
    engine.policy.remember({ scope: 'session', sessionId, toolName: 'ha_call_service', action: 'allow' });
    expect(await call(back)).toEqual({ cards: 0, allowed: true, confirmedByUser: undefined });

    // The card names the light, a hook has turned it into the lock.
    engine.setLifecycleHooks({ onPreTool: () => ({ allow: true, decision: 'ask', updatedInput: back }) });
    engine.policy.revokeRule(engine.policy.listRules().find((rule) => rule.matchKey === undefined)!.id!);
    expect(await call({ domain: 'light', service: 'turn_on' }, { scope: 'once' })).toEqual({ cards: 1, allowed: true, confirmedByUser: undefined });
    // It names the lock when the tool can describe the new call.
    describe = ({ domain }) => ({ label: `describes ${String(domain)}` });
    expect(await call({ domain: 'light', service: 'turn_on' }, { scope: 'once' })).toEqual({ cards: 1, allowed: true, confirmedByUser: true });
    expect(named).toBe('describes lock');
  } finally {
    engine.dispose();
    sink.close();
  }
});
