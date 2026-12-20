import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AcpAgentDriver,
  AcpHostError,
  createAcpStdioHost,
  runnerCeilingRefusal,
} from './index.ts';

describe('driver-acp patch ceiling, HTTP MCP SSRF, and wrapped Antigravity command guards', () => {
  test('runnerCeilingRefusal blocks timestamp/tab/dev-null patch escapes and nested object diff escapes', () => {
    const base = mkdtempSync(join(tmpdir(), 'gv-acp-d4-01-'));
    try {
      const ws = join(base, 'ws');
      const srcDir = join(ws, 'src');
      mkdirSync(srcDir, { recursive: true });
      const task = { workingDirectory: ws, writeScope: [srcDir] };

      const escapes = [
        { patch: '*** Begin Patch\n*** Update File: src/ok Mon /../../outside.txt\n@@\n+pwned\n*** End Patch' },
        { patch: '*** Begin Patch\n*** Update File: src/ok 2026-01-01 /../../outside.txt\n@@\n+pwned\n*** End Patch' },
        { patch: '*** Begin Patch\n*** Update File: src/ok\t/../../outside.txt\n@@\n+pwned\n*** End Patch' },
        { patch: '*** Begin Patch\n*** Update File: /dev/null Mon /../../outside.txt\n@@\n+pwned\n*** End Patch' },
        { patch: '--- a/src/ok.ts\t/../../outside.txt\n+++ b/src/ok.ts\t2026-01-01 00:00:00 +0000\n@@ -1 +1 @@\n-a\n+b' },
        { patch: { path: 'src/ok.ts', diff: '*** Begin Patch\n*** Update File: ../../outside.txt\n@@\n+pwned\n*** End Patch' } },
        { patch: {} },
      ];

      for (const rawInput of escapes) {
        const refusal = runnerCeilingRefusal(task, { kind: 'edit', rawInput });
        expect(refusal, `expected refusal for ${JSON.stringify(rawInput)}`).not.toBeNull();
      }

      // Valid unified diff with ISO timestamp targeting inside writeScope is allowed
      const okRefusal = runnerCeilingRefusal(task, {
        kind: 'edit',
        rawInput: {
          patch: '--- a/src/ok.ts\t2026-01-01 00:00:00 +0000\n+++ b/src/ok.ts 2026-01-01 00:00:00 +0000\n@@ -1 +1 @@\n-a\n+b',
        },
      });
      expect(okRefusal).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('createAcpStdioHost rejects cloud-metadata hosts and embedded userinfo in HTTP MCP server URLs', async () => {
    const outLines: string[] = [];
    const host = createAcpStdioHost(
      {
        supportsHttpMcp: true,
        async createSession() {
          return 's-mcp-1';
        },
        async runPrompt() {
          return { outcome: 'completed' };
        },
      },
      { writeLine: (line) => outLines.push(line) },
    );

    const badUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'https://user:pass@mcp.example.com/rpc',
    ];

    for (let i = 0; i < badUrls.length; i += 1) {
      outLines.length = 0;
      await host.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: i + 1,
          method: 'session/new',
          params: {
            cwd: '/tmp/ws',
            mcpServers: [{ name: `bad-${i}`, type: 'http', url: badUrls[i] }],
          },
        }),
      );
      expect(outLines.length).toBe(1);
      const reply = JSON.parse(outLines[0]!) as { error?: { code: number; message: string } };
      expect(reply.error?.code).toBe(-32602);
    }

    // Clean HTTPS URL succeeds
    outLines.length = 0;
    await host.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'session/new',
        params: {
          cwd: '/tmp/ws',
          mcpServers: [{ name: 'ok-srv', type: 'http', url: 'https://mcp.example.com/rpc' }],
        },
      }),
    );
    const okReply = JSON.parse(outLines[0]!) as { result?: { sessionId: string }; error?: unknown };
    expect(okReply.error).toBeUndefined();
    expect(okReply.result?.sessionId).toBe('s-mcp-1');
    host.dispose();
  });

  test('AcpAgentDriver refuses wrapped env/symlink commands targeting paused Antigravity binary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-acp-d4-32-'));
    try {
      const ws = join(dir, 'ws');
      mkdirSync(ws, { recursive: true });
      const cliBin = join(dir, 'cli');
      writeFileSync(cliBin, '#!/bin/sh\nexit 0\n');
      chmodSync(cliBin, 0o755);
      const agyLink = join(dir, 'agy');
      symlinkSync(cliBin, agyLink);
      const wrapperLink = join(dir, 'wrapper');
      symlinkSync(agyLink, wrapperLink);

      const envWrapped = new AcpAgentDriver({ command: ['env', 'agy', 'acp'] });
      await expect(envWrapped.startSession({ sessionId: 's-agy-env', cwd: ws })).rejects.toBeInstanceOf(AcpHostError);

      const symlinkWrapped = new AcpAgentDriver({ command: [wrapperLink, 'acp'] });
      await expect(symlinkWrapped.startSession({ sessionId: 's-agy-sym', cwd: ws })).rejects.toBeInstanceOf(AcpHostError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
