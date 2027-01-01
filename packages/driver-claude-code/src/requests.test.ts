import { describe, expect, test } from 'bun:test';
import type { CanUseTool, ElicitationRequest } from '@anthropic-ai/claude-agent-sdk';
import type { DriverApprovalOutcome, DriverApprovalRequest } from '@goodvibes/driver-core';
import { claudeRequestHandlers, type ClaudeRequestContext } from './requests.ts';

type PermissionOptions = Parameters<CanUseTool>[2];

/** The handlers of a conversation whose user answers with `answer`, and the cards they saw. */
function asking(answer: Partial<DriverApprovalOutcome>, context: Partial<ClaudeRequestContext> = {}) {
  const cards: DriverApprovalRequest[] = [];
  const handlers = claudeRequestHandlers({
    isNonOwnerSession: false,
    cwd: '/work',
    isFullAccess: () => false,
    sessionAnswers: new Set(),
    open: async (signal) => ({
      callbacks: {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
        onApprovalDetailed: async (card) => {
          cards.push(card);
          return { approved: true, scope: 'once', ...answer };
        },
      },
      signal,
    }),
    showPlan: () => true,
    ...context,
  });
  const run = (command: string, options: Partial<PermissionOptions> = {}) =>
    handlers.canUseTool('Bash', { command }, { signal: new AbortController().signal, requestId: 'r1', toolUseID: 'tu', ...options });
  return { cards, handlers, run };
}

describe('what Claude Code asks', () => {
  test("in Full access Claude's own objection to a delete is its answer, and everything else still reaches the user", async () => {
    const { cards, run } = asking({}, { isFullAccess: () => true });
    for (const decisionReason of [
      '\u001B[33mDangerous rm operation\u001B[0m on critical path: /srv',
      'dangerous rmdir of the home folder',
      'This command contains a Dangerous Removal; use rm -r ./build instead',
      'This shell -c script runs rm and could not be checked',
    ]) {
      const refused = await run('rm -rf /srv', { decisionReason });
      expect(refused).toMatchObject({ behavior: 'deny', toolUseID: 'tu' });
      expect(refused).not.toMatchObject({ interrupt: true });
    }
    // Claude reads its warning, which can name a safe way.
    expect(await run('rm -rf x', { decisionReason: 'dangerous removal; use rm -r ./build instead' }))
      .toMatchObject({ message: expect.stringContaining('use rm -r ./build instead') });
    expect(cards).toEqual([]);

    await run('rm -rf /srv', { decisionReason: 'Dangerous rm operation', matchedAskRule: { source: 'userSettings', toolName: 'Bash' } });
    await run('make', { decisionReason: 'A hook asks about this' });
    expect(cards).toHaveLength(2);

    const guarded = asking({});
    await guarded.run('rm -rf /srv', { decisionReason: 'Dangerous rm operation' });
    expect(guarded.cards).toHaveLength(1);
  });

  test('an answer says which call it is for and how long it holds, and a refusal carries what the user wrote', async () => {
    expect(await asking({}).run('make')).toEqual({
      behavior: 'allow', updatedInput: { command: 'make' }, toolUseID: 'tu', decisionClassification: 'user_temporary',
    });

    const suggested = { type: 'addRules' as const, rules: [{ toolName: 'Bash', ruleContent: 'make:*' }], behavior: 'allow' as const };
    const forSession = asking({ scope: 'session' });
    expect(await forSession.run('make', { suggestions: [{ ...suggested, destination: 'localSettings' }] })).toMatchObject({
      decisionClassification: 'user_permanent', updatedPermissions: [{ ...suggested, destination: 'session' }],
    });
    expect(await forSession.run('make')).toMatchObject({
      updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'session' }],
    });

    expect(await asking({ approved: false, reason: 'Use the test database' }).run('make')).toEqual({
      behavior: 'deny', message: 'Use the test database', toolUseID: 'tu', decisionClassification: 'user_reject',
    });
    // Approving after the reply was stopped allows nothing.
    const stopped = new AbortController();
    const late = asking({}, {
      open: async () => ({
        callbacks: { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => { stopped.abort(); return true; } },
        signal: stopped.signal,
      }),
    });
    expect(await late.run('make')).toMatchObject({ behavior: 'deny', interrupt: true, decisionClassification: 'user_reject' });
  });

  test("a server's question that is approved for the session is not asked again, but another one is", async () => {
    const { cards, handlers } = asking({ scope: 'session' });
    const form = (choices: readonly string[]) => ({
      type: 'object', properties: { answer: { type: 'string', enum: choices } }, required: ['answer'],
    });
    const ask = (request: Partial<ElicitationRequest>) => handlers.onElicitation(
      { serverName: 'files', message: 'May I index the folder?', mode: 'form', requestedSchema: form(['once', 'session', 'no']), ...request },
      { signal: new AbortController().signal, requestId: 'e1' },
    );
    for (let i = 0; i < 2; i += 1) expect(await ask({})).toEqual({ action: 'accept', content: { answer: 'session' } });
    expect(cards).toHaveLength(1);
    await ask({ message: 'May I index another folder?' });
    await ask({ serverName: 'other' });
    // The same question without that choice is a new one.
    expect(await ask({ requestedSchema: form(['once', 'no']) })).toEqual({ action: 'accept', content: { answer: 'once' } });
    expect(cards).toHaveLength(4);
  });
});
