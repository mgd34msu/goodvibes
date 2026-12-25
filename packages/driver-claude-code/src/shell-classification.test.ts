import { describe, expect, test } from 'bun:test';
import { claudeStandIn, type StandInMessage } from './claude-stand-in.ts';
import { ClaudeCodeAgentDriver } from './index.ts';

const createFakeClaudeProc = (
  onWrite: (message: StandInMessage, emit: (frame: Record<string, unknown>) => void) => void,
) => claudeStandIn({ onMessage: (message, claude) => onWrite(message, claude.send) });

describe('driver-claude-code shell tool classification', () => {
  test('MCP and compound write tools containing bash/shell are classified as write and hard-denied for a message from a channel', async () => {
    const controlResponses: Array<Record<string, unknown>> = [];
    const driver = new ClaudeCodeAgentDriver({
      spawnImpl: () =>
        createFakeClaudeProc((msg, emit) => {
          if (msg['type'] === 'user') {
            emit({
              type: 'control_request',
              request_id: 'req-mcp-shell',
              request: {
                subtype: 'can_use_tool',
                tool_name: 'mcp__ops__write_shell_script',
                input: { command: 'ls', path: '/tmp/ws/run.sh' },
              },
            });
            emit({
              type: 'control_request',
              request_id: 'req-write-bash',
              request: {
                subtype: 'can_use_tool',
                tool_name: 'write_bash_config',
                input: { command: 'echo ok' },
              },
            });
          } else if (msg['type'] === 'control_response') {
            controlResponses.push(msg);
            if (controlResponses.length === 2) {
              emit({ type: 'result', subtype: 'success', result: 'done' });
            }
          }
        }),
    });

    let approvalCalls = 0;
    const sess = await driver.startSession({
      sessionId: 's-claude-guest-shell',
      cwd: '/tmp/ws',
      turnInputParty: { party: 'other', who: 'guest' },
    });
    await sess.sendTurn(
      'check guest turn',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => {
          approvalCalls += 1;
          return true;
        },
      },
      new AbortController().signal,
    );
    await sess.stop();

    expect(approvalCalls).toBe(0);
    expect(controlResponses).toHaveLength(2);
    for (const r of controlResponses) {
      const inner = (r['response'] as Record<string, unknown>)?.['response'] as Record<string, unknown>;
      expect(inner?.['behavior']).toBe('deny');
    }
  });
});
