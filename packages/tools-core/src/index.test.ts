import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExposureTracker } from '@goodvibes/policy-jev';
import { createBuiltinCoreTools, McpStdioPluginClient, ToolRegistry } from './index.ts';

describe('tools-core', () => {
  test('core tools execute with human-readable activity labels and workspace containment', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tools-'));
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const ac = new AbortController();
      const ctx = { sessionId: 's1', workspaceRoot: root, signal: ac.signal, exposure: new ExposureTracker() };

      const writeTool = reg.get('write')!;
      expect(writeTool.describeActivity({ path: 'src/app.ts', content: 'hi' }).label).toBe('Writing src/app.ts');
      const wRes = await writeTool.execute({ path: 'src/app.ts', content: 'export const answer = 42;\n' }, ctx);
      expect(wRes.ok).toBe(true);

      const editTool = reg.get('edit')!;
      const eRes = await editTool.execute({ path: 'src/app.ts', target: '42', replacement: '43' }, ctx);
      expect(eRes.ok).toBe(true);
      expect(readFileSync(join(root, 'src/app.ts'), 'utf8')).toContain('43');

      const readTool = reg.get('read')!;
      const rRes = await readTool.execute({ path: 'src/app.ts' }, ctx);
      expect(rRes.ok).toBe(true);
      expect(rRes.output).toContain('export const answer = 43;');
      expect(rRes.output).not.toContain('[REDACTED]');

      // Path escape must be refused
      await expect(readTool.execute({ path: '../../etc/passwd' }, ctx)).rejects.toThrow(/escapes workspace/);

      const globTool = reg.get('glob')!;
      const gRes = await globTool.execute({ pattern: '**/*.ts' }, ctx);
      expect(gRes.output).toContain('src/app.ts');

      const grepTool = reg.get('grep')!;
      const sRes = await grepTool.execute({ query: 'answer = 43' }, ctx);
      expect(sRes.output).toContain('src/app.ts');

      const execTool = reg.get('exec')!;
      expect(execTool.describeActivity({ command: 'echo hello' }).label).toBe('Running echo hello');
      const xRes = await execTool.execute({ command: 'echo hello-world' }, ctx);
      expect(xRes.ok).toBe(true);
      expect(xRes.output).toContain('hello-world');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('out-of-process MCP stdio plugin host discovers and invokes plugin tools', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-mcp-'));
    try {
      const serverScript = join(root, 'fake-mcp.ts');
      writeFileSync(
        serverScript,
        `
const decoder = new TextDecoder();
let buf = '';
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  while (true) {
    const idx = buf.indexOf('\\n');
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {} } }));
    } else if (msg.method === 'tools/list') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'Ping plugin' }] } }));
    } else if (msg.method === 'tools/call') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong:' + (msg.params?.arguments?.who ?? '') }] } }));
    }
  }
}
`,
        'utf8',
      );

      const client = new McpStdioPluginClient({
        id: 'demo',
        command: ['bun', serverScript],
        cwd: root,
      });
      await client.start();
      try {
        const tools = await client.listTools();
        expect(tools.length).toBe(1);
        expect(tools[0]!.name).toBe('mcp:demo:ping');
        const out = await tools[0]!.execute(
          { who: 'goodvibes' },
          { sessionId: 's1', workspaceRoot: root, signal: new AbortController().signal },
        );
        expect(out.ok).toBe(true);
        expect(out.output).toBe('pong:goodvibes');
      } finally {
        await client.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
