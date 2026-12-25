import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { resolveClaudeProfileDir } from './auth.ts';
import { claudeStandIn, type StandInMessage } from './claude-stand-in.ts';
import { ClaudeCodeAgentDriver } from './index.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Claude profile symlink isolation and unverifiable read hard-deny', () => {
  test('resolveClaudeProfileDir expands symlinks before collapsing .. so ~/.goodvibes escapes are isolated to ~/.cache', () => {
    const base = makeTempDir('gv-claude-sym-');
    try {
      const home = homedir();
      const gvSub = join(home, '.goodvibes', 'v4');
      mkdirSync(gvSub, { recursive: true });
      const safeDir = join(base, 'safe');
      mkdirSync(safeDir, { recursive: true });
      symlinkSync(gvSub, join(safeDir, 'link-to-gv'));

      const profileDir = resolveClaudeProfileDir(`${safeDir}/link-to-gv/..`, 'work-profile', { create: false });
      expect(profileDir).toBeDefined();
      const relToGv = relative(join(home, '.goodvibes'), profileDir!);
      const insideGv = relToGv === '' || (relToGv !== '..' && !relToGv.startsWith(`..${sep}`));
      expect(insideGv).toBe(false);
      expect(profileDir).toContain('goodvibes-harness-profiles');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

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
