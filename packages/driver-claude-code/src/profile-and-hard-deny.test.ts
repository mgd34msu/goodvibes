import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { resolveClaudeProfileDir } from './auth.ts';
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

  test('ClaudeCodeDriver driverHardDeny blocks unverifiable read-tagged can_use_tool on non-owner & plan mode before onApproval', async () => {
    for (const mode of ['non-owner', 'plan'] as const) {
      let approvalCalled = 0;
      let controlReply: Record<string, unknown> | undefined;
      const driver = new ClaudeCodeAgentDriver({
        binaryPath: 'fake-claude',
        spawnImpl: () => {
          let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
          const enc = new TextEncoder();
          const emit = (obj: unknown): void => {
            ctrl?.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
          };
          const stdout = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
          let buf = '';
          return {
            stdin: {
              write(chunk: string | Uint8Array): number {
                const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
                buf += text;
                for (;;) {
                  const nl = buf.indexOf('\n');
                  if (nl === -1) break;
                  const line = buf.slice(0, nl).trim();
                  buf = buf.slice(nl + 1);
                  if (!line) continue;
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (msg['type'] === 'user') {
                    emit({
                      type: 'control_request',
                      request_id: 'req-bad-read',
                      request: {
                        subtype: 'can_use_tool',
                        tool_name: 'Read',
                        input: ['not', 'a', 'plain', 'object'],
                      },
                    });
                  } else if (msg['type'] === 'control_response') {
                    controlReply = msg;
                    emit({ type: 'result', subtype: 'success', result: 'done' });
                  }
                }
                return text.length;
              },
            },
            stdout,
            exited: Promise.resolve(0),
            kill() { try { ctrl?.close(); } catch { /* closed */ } },
          };
        },
      });

      const session = await driver.startSession({
        sessionId: `s-claude-hard-deny-${mode}`,
        cwd: '/tmp',
        ...(mode === 'plan' ? { permissionMode: 'plan' as const } : { turnInputParty: { party: 'other' as const, who: 'guest' } }),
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
      const outer = controlReply?.['response'] as Record<string, unknown> | undefined;
      const inner = outer?.['response'] as Record<string, unknown> | undefined;
      expect(inner?.['behavior']).toBe('deny');
      await session.stop();
    }
  });
});
