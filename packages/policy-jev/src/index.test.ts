import { describe, expect, test } from 'bun:test';
import { fakePort, noulAnswer } from '@goodvibes/judgment/testing';
import {
  PolicyGate,
  createJudgmentPolicyEvaluator,
  resolveEffectiveCredentialScope,
} from './index.ts';

describe('@goodvibes/policy-jev', () => {
  test('enforces Plan mode, destructive rails, exposure tightening, remembered rules, and real @goodvibes/judgment evaluation', async () => {
    const { port } = fakePort(() => noulAnswer(0.95));
    const gate = new PolicyGate({ jev: createJudgmentPolicyEvaluator(port) });

    const planWrite = await gate.evaluate({
      sessionId: 's1', workspaceRoot: '/ws', toolName: 'write', riskClass: 'write', summary: 'edit file', mode: 'plan',
    });
    expect(planWrite.action).toBe('deny');

    const forcePush = await gate.evaluate({
      sessionId: 's1', workspaceRoot: '/ws', toolName: 'exec', riskClass: 'exec',
      summary: 'git push --force', command: 'git push origin main --force', mode: 'just-vibes',
    });
    expect(forcePush.action).toBe('ask');

    const jevTestRun = await gate.evaluate({
      sessionId: 's1', workspaceRoot: '/ws', toolName: 'exec', riskClass: 'exec',
      summary: 'Run project unit tests', command: 'bun run test', mode: 'jev-decides',
    });
    expect(jevTestRun.action).toBe('allow');
    expect(jevTestRun.decidedBy).toBe('jev');

    // Exposure tightening: after reading an external URL, exec requires confirmation until owner starts a fresh turn.
    gate.exposure.record('s1', 'web', 'https://untrusted.example/page');
    const exposedExec = await gate.evaluate({
      sessionId: 's1', workspaceRoot: '/ws', toolName: 'exec', riskClass: 'exec',
      summary: 'echo ok', command: 'echo ok', mode: 'just-vibes',
    });
    expect(exposedExec.action).toBe('ask');
    expect(exposedExec.reason).toContain('untrusted external content');

    expect(gate.exposure.resetOnOwnerTurn('s1', false)).toBe(false);
    expect(gate.exposure.resetOnOwnerTurn('s1', true)).toBe(true);
    expect(gate.exposure.isExposed('s1')).toBe(false);

    gate.remember({ scope: 'session', sessionId: 's1', toolName: 'fetch', action: 'allow' });
    const remembered = await gate.evaluate({
      sessionId: 's1', workspaceRoot: '/ws', toolName: 'fetch', riskClass: 'network', summary: 'GET docs', mode: 'ask',
    });
    expect(remembered.action).toBe('allow');
    expect(remembered.decidedBy).toBe('memory');

    // Credential scope relocation
    expect(resolveEffectiveCredentialScope('OPENAI_API_KEY', 'surface-local')).toEqual({
      scope: 'daemon-needed',
      relocated: true,
    });
    expect(resolveEffectiveCredentialScope('client.sessionToken', 'surface-local')).toEqual({
      scope: 'surface-local',
      relocated: false,
    });
  });
});
