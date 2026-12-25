import { describe, expect, test } from 'bun:test';
import { claudeStandIn } from './claude-stand-in.ts';
import { ClaudeCodeAgentDriver } from './index.ts';

describe('Claude Code in a container', () => {
  test('splits readOnlyWorkspaceRoots into extraRoBinds only (never extraRwBinds) and sets readOnlyCwd for plan, non-owner, and read-only cwd', async () => {
    const capturedOpts: Array<{
      readonly extraRoBinds?: readonly string[] | undefined;
      readonly extraRwBinds?: readonly string[] | undefined;
      readonly readOnlyCwd?: boolean | undefined;
    }> = [];
    const driver = new ClaudeCodeAgentDriver({
      binaryPath: 'claude',
      requireOsContainment: true,
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({
          extraRoBinds: opts.extraRoBinds,
          extraRwBinds: opts.extraRwBinds,
          readOnlyCwd: opts.readOnlyCwd,
        });
        const claude = claudeStandIn({
          onMessage: (message) => {
            if (message.type === 'user') claude.send({ type: 'result', result: 'ok' });
          },
        });
        return {
          ...claude,
          pid: 52001,
          wrappedCmd: [...argv],
          containmentStatus: 'host',
          sandboxedWithBwrap: false,
          sandboxBackend: 'none',
        };
      },
    });
    const cbs = { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false };
    const session = await driver.startSession({
      sessionId: 'claude_ro_binds',
      cwd: '/workspace/primary',
      additionalWorkspaceRoots: ['/workspace/rw-repo', '/workspace/ro-repo'],
      readOnlyWorkspaceRoots: ['/workspace/ro-repo'],
    });
    await session.sendTurn('check binds', cbs, new AbortController().signal);
    expect(capturedOpts).toHaveLength(1);
    expect(capturedOpts[0]!.readOnlyCwd).toBeUndefined();
    expect(capturedOpts[0]!.extraRwBinds).toContain('/workspace/rw-repo');
    expect(capturedOpts[0]!.extraRwBinds).not.toContain('/workspace/ro-repo');
    expect(capturedOpts[0]!.extraRoBinds).toContain('/workspace/ro-repo');
    await session.stop();

    for (const [label, opts] of [
      ['plan', { sessionId: 'claude_ro_plan', cwd: '/workspace/primary', permissionMode: 'plan' as const }],
      ['non-owner', { sessionId: 'claude_ro_nonowner', cwd: '/workspace/primary', turnInputParty: { party: 'other' as const, who: 'peer' } }],
      ['ro-cwd', { sessionId: 'claude_ro_cwd', cwd: '/workspace/ro-repo', readOnlyWorkspaceRoots: ['/workspace/ro-repo'] }],
    ] as const) {
      const prevLen = capturedOpts.length;
      const s = await driver.startSession(opts);
      await s.sendTurn(`check ${label}`, cbs, new AbortController().signal);
      expect(capturedOpts.length).toBe(prevLen + 1);
      expect(capturedOpts[prevLen]!.readOnlyCwd).toBe(true);
      await s.stop();
    }
  });
});
