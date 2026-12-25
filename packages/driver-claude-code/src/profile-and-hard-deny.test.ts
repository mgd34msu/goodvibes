import { describe, expect, test } from 'bun:test';
import { claudeStandIn, type StandInMessage } from './claude-stand-in.ts';
import { ClaudeCodeAgentDriver } from './index.ts';

describe('Claude Code unverifiable read hard-deny', () => {
  test('ClaudeCodeDriver driverHardDeny blocks unverifiable read-tagged can_use_tool on non-owner turns before onApproval', async () => {
    let approvalCalled = 0;
    let reply: StandInMessage | undefined;
    const driver = new ClaudeCodeAgentDriver({
      binaryPath: 'fake-claude',
      spawnImpl: () => claudeStandIn({
        onMessage: (message, claude) => {
          if (message.type === 'user') {
            claude.send({
              type: 'control_request',
              request_id: 'req-bad-read',
              request: { subtype: 'can_use_tool', tool_name: 'Read', input: ['not', 'a', 'plain', 'object'], tool_use_id: 'read-1' },
            });
          } else if (message.type === 'control_response') {
            reply = message;
            claude.send({ type: 'result', subtype: 'success', result: 'done' });
          }
        },
      }),
    });
    const session = await driver.startSession({
      sessionId: 's-claude-hard-deny-non-owner',
      cwd: '/tmp',
      turnInputParty: { party: 'other', who: 'guest' },
    });
    await session.sendTurn(
      'read something',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => {
          approvalCalled += 1;
          return true;
        },
      },
      new AbortController().signal,
    );
    expect(approvalCalled).toBe(0);
    expect(reply?.response?.response?.['behavior']).toBe('deny');
    await session.stop();
  });
});
