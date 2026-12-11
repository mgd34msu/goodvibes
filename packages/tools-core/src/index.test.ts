import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExposureTracker } from '@goodvibes/policy-jev';
import { createBuiltinCoreTools, expandWorkspaceAtFileMentions, McpStdioPluginClient, McpStdioServer, ToolRegistry } from './index.ts';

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

  test('supports structured multimodal read images, .ipynb cell editing, and McpStdioServer protocol', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tools-m14-'));
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());

      // Multimodal image read returns concise text + structured images[] out-of-band (never flooding text with raw base64)
      const pngBytes = Buffer.from('89504e470d0a1a0a', 'hex');
      writeFileSync(join(root, 'pixel.png'), pngBytes);
      const readTool = reg.get('read')!;
      const imgRes = await readTool.execute({ path: 'pixel.png' }, { sessionId: 's1', workspaceRoot: root, signal: new AbortController().signal });
      expect(imgRes.ok).toBe(true);
      expect(imgRes.output).toContain('Attached image/png');
      expect(imgRes.output).not.toContain(pngBytes.toString('base64'));
      expect(imgRes.images?.[0]?.mimeType).toBe('image/png');
      expect(imgRes.images?.[0]?.dataBase64).toBe(pngBytes.toString('base64'));

      // .ipynb Jupyter notebook cell editing
      writeFileSync(join(root, 'demo.ipynb'), JSON.stringify({ cells: [{ cell_type: 'code', source: ['x = 1\n'] }], metadata: {}, nbformat: 4, nbformat_minor: 5 }));
      const editTool = reg.get('edit')!;
      const nbRes = await editTool.execute({ path: 'demo.ipynb', cellIndex: 0, replacement: 'x = 42\n' }, { sessionId: 's1', workspaceRoot: root, signal: new AbortController().signal });
      expect(nbRes.ok).toBe(true);
      const parsedNb = JSON.parse(readFileSync(join(root, 'demo.ipynb'), 'utf8')) as { cells: Array<{ source: string[] }> };
      expect(parsedNb.cells[0]?.source.join('')).toBe('x = 42\n');

      // McpStdioServer initialize + tools/list + tools/call
      const replies: string[] = [];
      const mcpSrv = new McpStdioServer({ tools: reg, workspaceRoot: root, writeLine: (l) => replies.push(l) });
      await mcpSrv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
      await mcpSrv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
      await mcpSrv.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'read', arguments: { path: 'pixel.png' } } }));
      expect(JSON.parse(replies[0]!).result.serverInfo.name).toBe('goodvibes-mcp-server');
      expect(JSON.parse(replies[1]!).result.tools.some((t: { name: string }) => t.name === 'delegate_wait')).toBe(true);
      expect(JSON.parse(replies[2]!).result.content.some((c: { type: string }) => c.type === 'image')).toBe(true);

      // Milestone 17 AX: read line-truncation notice, friendly ENOENT/EISDIR hints, edit hint, shared @file expansion
      writeFileSync(join(root, 'big.txt'), Array.from({ length: 450 }, (_, i) => `line-${i + 1}`).join('\n'), 'utf8');
      const bigRead = await readTool.execute({ path: 'big.txt' }, { sessionId: 's1', workspaceRoot: root, signal: new AbortController().signal });
      expect(bigRead.ok).toBe(true);
      expect(bigRead.output).toContain('Showing lines 1-400 of 450');
      expect(bigRead.output).toContain('startLine=401');

      const missingRead = await readTool.execute({ path: 'nope.txt' }, { sessionId: 's1', workspaceRoot: root, signal: new AbortController().signal });
      expect(missingRead.ok).toBe(false);
      expect(missingRead.error).toContain('glob');

      const missEdit = await editTool.execute({ path: 'big.txt', target: 'not-present', replacement: 'x' }, { sessionId: 's1', workspaceRoot: root, signal: new AbortController().signal });
      expect(missEdit.ok).toBe(false);
      expect(missEdit.error).toContain('Re-read');

      const atExp = expandWorkspaceAtFileMentions('Inspect @big.txt and @../outside.txt', root);
      expect(atExp.attachedFiles).toEqual(['big.txt']);
      expect(atExp.expanded).toContain('<file path="big.txt">');
      expect(atExp.warnings.some((w) => w.includes('outside workspace'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
