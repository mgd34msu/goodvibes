import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildClaudeCodeArgs,
  ClaudeCodeAgentDriver,
  type ClaudeSpawnFn,
  type ClaudeSubprocessLike,
} from './index.ts';

describe('ClaudeCodeAgentDriver rollback & multi-repo --add-dir parity', () => {
  test('buildClaudeCodeArgs emits --add-dir for additionalWorkspaceRoots and rejects leading-dash injection', () => {
    const args = buildClaudeCodeArgs({
      additionalWorkspaceRoots: ['/workspace/repo-b', '/workspace/repo-c'],
    });
    expect(args).toContain('--add-dir');
    const addDirs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--add-dir' && args[i + 1]) addDirs.push(args[i + 1]!);
    }
    expect(addDirs).toEqual(['/workspace/repo-b', '/workspace/repo-c']);

    expect(() => buildClaudeCodeArgs({ additionalWorkspaceRoots: ['--dangerously-skip-permissions'] })).toThrow(
      /must not start with "-"/i,
    );
  });

  test('passes --add-dir on spawn and rollback rewinds session state, stops stale child, and rebuilds handoff history', async () => {
    const spawnedCmds: Array<readonly string[]> = [];
    const writtenPrompts: string[] = [];
    let spawnCount = 0;

    const stubSpawn: ClaudeSpawnFn = (cmd) => {
      spawnedCmds.push(cmd);
      const childIdx = ++spawnCount;
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const enc = new TextEncoder();
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
        },
      });
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>((r) => {
        resolveExit = r;
      });
      let closed = false;
      const close = (): void => {
        if (closed) return;
        closed = true;
        try { ctrl.close(); } catch { /* ignore */ }
        resolveExit(0);
      };

      const proc: ClaudeSubprocessLike = {
        pid: 51000 + childIdx,
        stdout,
        exited,
        stdin: {
          write(raw: string | Uint8Array) {
            const text = typeof raw === 'string' ? raw : new TextDecoder().decode(raw);
            for (const line of text.split('\n').filter(Boolean)) {
              const msg = JSON.parse(line) as Record<string, unknown>;
              if (msg['type'] === 'user') {
                const message = msg['message'] as { content?: string };
                writtenPrompts.push(String(message.content ?? ''));
                ctrl.enqueue(enc.encode(`${JSON.stringify({
                  type: 'system',
                  subtype: 'init',
                  session_id: `claude_sid_${childIdx}`,
                })}\n`));
                ctrl.enqueue(enc.encode(`${JSON.stringify({
                  type: 'result',
                  result: `reply-from-child-${childIdx}`,
                  usage: { input_tokens: 10, output_tokens: 5 },
                })}\n`));
              }
            }
          },
        },
        kill() {
          close();
        },
      };
      return proc;
    };

    const driver = new ClaudeCodeAgentDriver({ spawnImpl: stubSpawn });
    expect(driver.capabilities.rollback).toBe(true);

    const session = await driver.startSession({
      sessionId: 'claude_rb_1',
      cwd: '/workspace/repo-a',
      additionalWorkspaceRoots: ['/workspace/repo-b'],
    });

    const cbs = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => false,
    };

    await session.sendTurn('turn 1 prompt', cbs, new AbortController().signal);
    await session.sendTurn('turn 2 prompt', cbs, new AbortController().signal);

    // First spawn received --add-dir /workspace/repo-b
    expect(spawnedCmds).toHaveLength(1);
    const firstCmd = spawnedCmds[0]!;
    expect(firstCmd.includes('--add-dir')).toBe(true);
    expect(firstCmd[firstCmd.indexOf('--add-dir') + 1]).toBe('/workspace/repo-b');

    // Rolling back more turns than exist returns false cleanly
    expect(await session.rollback!(5)).toBe(false);

    // Rolling back 1 turn stops stale child, drops Turn 2, clears --resume, and prepares handoff with Turn 1 only
    expect(await session.rollback!(1)).toBe(true);

    await session.sendTurn('turn 2 replacement', cbs, new AbortController().signal);
    expect(spawnedCmds).toHaveLength(2);
    // Second spawn must NOT carry --resume of discarded future state
    expect(spawnedCmds[1]!.includes('--resume')).toBe(false);
    // Rewound handoff includes turn 1 but NOT discarded turn 2
    const thirdPrompt = writtenPrompts[2] ?? '';
    expect(thirdPrompt).toContain('turn 1 prompt');
    expect(thirdPrompt).not.toContain('turn 2 prompt');
    expect(thirdPrompt).toContain('turn 2 replacement');

    await session.stop();
  });

  test('splits readOnlyWorkspaceRoots into extraRoBinds only (never extraRwBinds) and sets readOnlyCwd for plan, non-owner, and read-only cwd', async () => {
    const capturedOpts: Array<{
      readonly extraRoBinds?: readonly string[] | undefined;
      readonly extraRwBinds?: readonly string[] | undefined;
      readonly readOnlyCwd?: boolean | undefined;
    }> = [];
    const driver = new ClaudeCodeAgentDriver({
      binaryPath: 'claude',
      spawnContainedImpl: (argv, opts) => {
        capturedOpts.push({
          extraRoBinds: opts.extraRoBinds,
          extraRwBinds: opts.extraRwBinds,
          readOnlyCwd: opts.readOnlyCwd,
        });
        const enc = new TextEncoder();
        let ctrl!: ReadableStreamDefaultController<Uint8Array>;
        const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((r) => { resolveExit = r; });
        return {
          pid: 52001,
          stdout,
          stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
          exited,
          wrappedCmd: [...argv],
          containmentStatus: 'host',
          sandboxedWithBwrap: false,
          sandboxBackend: 'none',
          stdin: {
            write: () => {
              ctrl.enqueue(enc.encode(`${JSON.stringify({ type: 'result', result: 'ok' })}\n`));
            },
          },
          kill: () => {
            try { ctrl.close(); } catch { /* ignore */ }
            resolveExit(0);
          },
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

  test('hard-denies can_use_tool writes inside readOnlyWorkspaceRoots (including symlinked nonexistent targets) before onApproval', async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'gv-claude-ro-perm-')));
    const rwDir = join(base, 'rw');
    const roDir = join(base, 'ro');
    mkdirSync(rwDir, { recursive: true });
    mkdirSync(roDir, { recursive: true });
    const symToRo = join(rwDir, 'sym-ro');
    symlinkSync(roDir, symToRo, 'dir');

    try {
      const responses: Array<Record<string, unknown>> = [];
      const approvedTools: string[] = [];
      const driver = new ClaudeCodeAgentDriver({
        binaryPath: 'claude',
        spawnImpl: () => {
          const enc = new TextEncoder();
          let ctrl!: ReadableStreamDefaultController<Uint8Array>;
          const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
          let resolveExit!: (code: number) => void;
          const exited = new Promise<number>((r) => { resolveExit = r; });
          let pendingCount = 0;
          return {
            pid: 52002,
            stdout,
            stderr: new ReadableStream<Uint8Array>({ start(c) { c.close(); } }),
            exited,
            stdin: {
              write: (chunk) => {
                const raw = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
                for (const line of raw.split('\n').filter(Boolean)) {
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (msg['type'] === 'user') {
                    pendingCount = 4;
                    const reqs = [
                      { id: 'r_ro_write', tool_name: 'Write', input: { file_path: join(roDir, 'blocked.ts'), content: 'x' } },
                      { id: 'r_sym_write', tool_name: 'Edit', input: { file_path: join(symToRo, 'future', 'blocked.ts') } },
                      { id: 'r_ro_read', tool_name: 'Read', input: { file_path: join(roDir, 'ok.ts') } },
                      { id: 'r_rw_write', tool_name: 'Write', input: { file_path: join(rwDir, 'ok.ts'), content: 'x' } },
                    ];
                    for (const r of reqs) {
                      ctrl.enqueue(enc.encode(`${JSON.stringify({
                        type: 'control_request',
                        request_id: r.id,
                        request: { subtype: 'can_use_tool', tool_name: r.tool_name, input: r.input },
                      })}\n`));
                    }
                  } else if (msg['type'] === 'control_response') {
                    responses.push(msg);
                    pendingCount -= 1;
                    if (pendingCount === 0) {
                      ctrl.enqueue(enc.encode(`${JSON.stringify({ type: 'result', result: 'done' })}\n`));
                    }
                  }
                }
              },
            },
            kill: () => {
              try { ctrl.close(); } catch { /* ignore */ }
              resolveExit(0);
            },
          };
        },
      });
      const session = await driver.startSession({
        sessionId: 'claude_ro_perm_sess',
        cwd: rwDir,
        additionalWorkspaceRoots: [roDir],
        readOnlyWorkspaceRoots: [roDir],
      });
      await session.sendTurn(
        'test ro perm',
        {
          onDelta: () => {},
          onToolCall: () => {},
          onToolResult: () => {},
          onApproval: async (req) => {
            approvedTools.push(`${req.callId}:${req.toolName}`);
            return true;
          },
        },
        new AbortController().signal,
      );
      expect(approvedTools).toEqual(['r_ro_read:Read', 'r_rw_write:Write']);
      const byId = new Map(
        responses.map((r) => {
          const inner = r['response'] as Record<string, unknown>;
          return [String(inner['request_id']), inner['response'] as Record<string, unknown>];
        }),
      );
      expect(byId.get('r_ro_write')?.['behavior']).toBe('deny');
      expect(byId.get('r_sym_write')?.['behavior']).toBe('deny');
      expect(byId.get('r_ro_read')?.['behavior']).toBe('allow');
      expect(byId.get('r_rw_write')?.['behavior']).toBe('allow');
      await session.stop();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
