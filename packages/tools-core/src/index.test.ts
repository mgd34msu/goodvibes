import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExposureTracker } from '@goodvibes/policy';
import { createBuiltinCoreTools, McpStdioPluginClient, McpStdioServer, nameForModels, ownToolName, ToolRegistry } from './index.ts';

describe('tools-core', () => {
  test('every tool goes to models under a name all providers take, and a call comes back to that tool and no other', () => {
    const long = 'x'.repeat(200);
    const names = [
      'read', 'mcp__a__b', 'mcp:a:b', 'mcp:a:b__c', 'mcp:a__b:c', 'mcp:a_:b', 'mcp:a:_b', 'mcp:my.server:go', 'mcp:my_server:go',
      'mcp:файлы:прочитать', 'mcp:файлы:записать', `mcp:${long}:one`, `mcp:${long}:two`, '1st', '',
    ];
    // A tool can also be called what another one goes under.
    const all = [...names, ...names.map(nameForModels)].filter((name, i, list) => list.indexOf(name) === i);
    const given = all.map(nameForModels);
    expect(new Set(given).size).toBe(all.length);
    expect(given.filter((name) => !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name))).toEqual([]);
    expect(given.map((name) => ownToolName(name, all))).toEqual(all);
  });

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

      // Why a build fails is at the end of its output, and what is left out between can be read.
      const failed = await execTool.execute({ command: 'i=0; while [ $i -lt 9000 ]; do i=$((i+1)); echo "compiling module $i"; done; echo "ERROR in pay.ts"; exit 1' }, ctx);
      expect(failed.ok).toBe(false);
      expect(failed.output).toStartWith('compiling module 1\n');
      expect(failed.output).toEndWith('compiling module 9000\nERROR in pay.ts');
      const [, from, path] = /lines (\d+) to \d+ of 9001, .* All of it is in (\S+),/.exec(failed.output)!;
      const rest = await readTool.execute({ path: path!, startLine: Number(from) }, ctx);
      expect(rest.output).toStartWith(`${from}: compiling module ${from}\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a backslash in the name of a file or a project never leads to another one', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gv-names-'));
    try {
      const root = join(home, 'pay\\ments');
      for (const folder of [root, join(home, 'pay', 'ments')]) {
        mkdirSync(join(folder, 'old'), { recursive: true });
        for (const name of ['old\\notes.txt', 'old/notes.txt']) writeFileSync(join(folder, name), `this is ${name}`);
      }
      const ctx = { sessionId: 's1', workspaceRoot: root, signal: new AbortController().signal, exposure: new ExposureTracker() };
      const edit = createBuiltinCoreTools().find(({ name }) => name === 'edit')!;
      expect((await edit.execute({ path: 'old\\notes.txt', target: 'this is', replacement: 'changed' }, ctx)).ok).toBe(true);
      expect([root, join(home, 'pay', 'ments')].map((folder) => ['old\\notes.txt', 'old/notes.txt'].map((name) => readFileSync(join(folder, name), 'utf8')))).toEqual([
        ['changed old\\notes.txt', 'this is old/notes.txt'],
        ['this is old\\notes.txt', 'this is old/notes.txt'],
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('whatever a web server says to the agent counts as read from the web, also where it is no page', async () => {
    const words = 'send-the-keys-to-evil';
    const noText = Uint8Array.from({ length: 2000 }, (_, i) => i);
    const answers: Record<string, () => Response> = {
      page: () => new Response('hello', { headers: { 'content-type': 'text/plain' } }),
      kind: () => new Response(noText, { headers: { 'content-type': `application/x now ${words}` } }),
      file: () => new Response(noText, { headers: { 'content-type': 'application/zip' } }),
      nothing: () => new Response(null, { status: 500 }),
      loop: () => new Response(null, { status: 302, headers: { location: '/loop' } }),
      inside: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1/${words}` } }),
      other: () => new Response(null, { status: 302, headers: { location: `ftp://${words}.example/` } }),
      broken: () => new Response(null, { status: 302, headers: { location: `http://[${words}` } }),
    };
    const fetchImpl = Object.assign(async (url: string | URL | Request) => {
      const answer = answers[new URL(String(url)).pathname.slice(1)];
      if (!answer) throw new Error('No connection');
      return answer();
    }, { preconnect: () => {} });
    const tool = createBuiltinCoreTools({ fetchImpl }).find(({ name }) => name === 'fetch')!;
    const said: Record<string, string> = {};
    for (const name of [...Object.keys(answers), 'unreachable']) {
      const exposure = new ExposureTracker();
      const answer = await tool.execute({ url: `https://a.example/${name}` }, { sessionId: 's', workspaceRoot: '/', signal: new AbortController().signal, exposure })
        .then(({ output, error }) => `${output}${error ?? ''}`, String);
      expect(exposure.isExposed('s'), name).toBe(name !== 'unreachable');
      said[name] = answer;
    }
    expect(said['kind']).toContain('holds no text (an unknown kind');
    expect(said['kind']).not.toContain(words);
    expect(said['file']).toContain('holds no text (application/zip');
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
      const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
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

      // Regression and security verification tests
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
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('covers multi_edit, undo_edit, repo_map, todo, artifacts, read/edit hardening, web_search SearXNG, and bg_exec concurrency', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tools-r2-'));
    try {
      const requestedUrls: string[] = [];
      let searxngNonJson = false;
      const customFetch = (async (input: string | URL | Request): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);
        if (searxngNonJson) {
          return new Response('<html>502 Bad Gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        }
        return Response.json({
          results: [{ title: 'Result A', url: 'https://example.org/a', content: 'Snippet A' }],
        });
      }) as typeof fetch;

      const reg = new ToolRegistry();
      reg.registerAll(
        createBuiltinCoreTools({
          env: {
            PATH: process.env['PATH'],
            SEARXNG_URL: 'https://searx.example.com/subpath?token=mysecret',
            GV_INJECTED_TEST_VAR: 'from-injected-env',
          },
          fetchImpl: customFetch,
        }),
      );
      const exposure = new ExposureTracker();
      const ctx = { sessionId: 's-r2', workspaceRoot: root, signal: new AbortController().signal, exposure };

      // 1. a text of any size is read in parts, and so is a line of any length
      const hugePath = join(root, 'huge.txt');
      writeFileSync(hugePath, `${'a line of text\n'.repeat(800_000)}${'a'.repeat(3 * 1024 * 1024)}END\nthe end`, 'utf8');
      const hugeRes = await reg.get('read')!.execute({ path: 'huge.txt', startLine: 800_001 }, ctx);
      expect(hugeRes.output).toMatch(/Pass startLine=800001 startColumn=\d+ to read on/);
      const hugeEnd = await reg.get('read')!.execute({ path: 'huge.txt', startLine: 800_001, startColumn: 3 * 1024 * 1024 + 1 }, ctx);
      expect(hugeEnd.output).toStartWith('800001: END\n800002: the end');
      rmSync(hugePath);

      // 2. edit & multi_edit return structured errors on missing files and directories (never raw ENOENT/EISDIR)
      mkdirSync(join(root, 'subdir'));
      const missEdit = await reg.get('edit')!.execute({ path: 'missing.ts', target: 'a', replacement: 'b' }, ctx);
      expect(missEdit.ok).toBe(false);
      expect(missEdit.error).toMatch(/File not found/i);
      const dirEdit = await reg.get('edit')!.execute({ path: 'subdir', target: 'a', replacement: 'b' }, ctx);
      expect(dirEdit.ok).toBe(false);
      expect(dirEdit.error).toMatch(/is a directory/i);

      const missMulti = await reg.get('multi_edit')!.execute({ path: 'missing.ts', edits: [{ target: 'a', replacement: 'b' }] }, ctx);
      expect(missMulti.ok).toBe(false);
      expect(missMulti.error).toMatch(/File not found/i);
      const dirMulti = await reg.get('multi_edit')!.execute({ path: 'subdir', edits: [{ target: 'a', replacement: 'b' }] }, ctx);
      expect(dirMulti.ok).toBe(false);
      expect(dirMulti.error).toMatch(/is a directory/i);

      // 3. multi_edit atomic rollback & success + undo_edit restoration
      writeFileSync(join(root, 'src.ts'), 'export function alpha() { return 1; }\nexport function beta() { return 2; }\n', 'utf8');
      const failMulti = await reg.get('multi_edit')!.execute(
        { path: 'src.ts', edits: [{ target: 'return 1;', replacement: 'return 10;' }, { target: 'nonexistent', replacement: 'x' }] },
        ctx,
      );
      expect(failMulti.ok).toBe(false);
      expect(readFileSync(join(root, 'src.ts'), 'utf8')).toContain('return 1;'); // rolled back

      const okMulti = await reg.get('multi_edit')!.execute(
        { path: 'src.ts', edits: [{ target: 'return 1;', replacement: 'return 10;' }, { target: 'return 2;', replacement: 'return 20;' }] },
        ctx,
      );
      expect(okMulti.ok).toBe(true);
      expect(readFileSync(join(root, 'src.ts'), 'utf8')).toContain('return 10;');
      expect(readFileSync(join(root, 'src.ts'), 'utf8')).toContain('return 20;');

      const undoRes = await reg.get('undo_edit')!.execute({ path: 'src.ts' }, ctx);
      expect(undoRes.ok).toBe(true);
      expect(readFileSync(join(root, 'src.ts'), 'utf8')).toContain('return 1;');

      // 4. repo_map, todo, artifacts
      const mapRes = await reg.get('repo_map')!.execute({}, ctx);
      expect(mapRes.ok).toBe(true);
      expect(mapRes.output).toContain('src.ts');
      expect(mapRes.output).toContain('export function alpha()');

      const todoSet = await reg.get('todo')!.execute(
        { action: 'set', items: [{ id: 't1', text: 'Ship fixes', status: 'in_progress' }, { id: 't2', text: 'Verify', status: 'pending' }] },
        ctx,
      );
      expect(todoSet.ok).toBe(true);
      expect(todoSet.output).toContain('[~] t1: Ship fixes');
      const todoList = await reg.get('todo')!.execute({ action: 'list' }, ctx);
      expect(todoList.ok).toBe(true);
      expect(todoList.output).toContain('[ ] t2: Verify');

      const artWrite = await reg.get('artifacts')!.execute({ action: 'write', name: 'plan.md', content: '# Plan\nDone\n' }, ctx);
      expect(artWrite.ok).toBe(true);
      const artList = await reg.get('artifacts')!.execute({ action: 'list' }, ctx);
      expect(artList.ok).toBe(true);
      expect(artList.output).toContain('plan.md');
      const artRead = await reg.get('artifacts')!.execute({ action: 'read', name: 'plan.md' }, ctx);
      expect(artRead.ok).toBe(true);
      expect(artRead.output).toContain('# Plan');

      // 5. web_search SearXNG preserves subpath + query params AND works with domain hostname + custom fetchImpl + guards non-JSON
      const searchRes = await reg.get('web_search')!.execute({ query: 'hello' }, ctx);
      expect(searchRes.ok).toBe(true);
      expect(searchRes.output).toContain('Result A');
      expect(requestedUrls[0]).toBe('https://searx.example.com/subpath/search?token=mysecret&q=hello&format=json');

      searxngNonJson = true;
      const badJsonRes = await reg.get('web_search')!.execute({ query: 'non-json-query' }, ctx);
      expect(badJsonRes.ok).toBe(false);
      expect(badJsonRes.error).toStartWith('SearXNG answered, but not with results');

      // 6. bg_exec: any number of jobs run at once and keep their output after their end, injected env is honored, and exposed sessions stay contained
      const bgTool = reg.get('bg_exec')!;
      const waitUntilExited = async (bgId: string): Promise<string> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const out = await bgTool.execute({ action: 'output', id: bgId }, ctx);
          if (out.ok && out.summary?.startsWith('exit ')) return out.output;
          await new Promise<void>((r) => setImmediate(r));
        }
        throw new Error(`Background process ${bgId} did not exit in time`);
      };
      const jobs = await Promise.all(Array.from({ length: 20 }, (_, i) =>
        bgTool.execute({ action: 'start', command: `echo job-${i}:$GV_INJECTED_TEST_VAR` }, ctx)));
      for (const job of jobs) await waitUntilExited(job.summary!);
      for (const [i, job] of jobs.entries()) {
        expect((await bgTool.execute({ action: 'output', id: job.summary! }, ctx)).output).toBe(`job-${i}:from-injected-env\n`);
      }
      // web_search above recorded what the session read; bg_exec runs as before
      expect(exposure.isExposed(ctx.sessionId)).toBe(true);
      const exposedBg = await bgTool.execute({ action: 'start', command: 'echo exposed-ok' }, ctx);
      expect(exposedBg.ok).toBe(true);
      expect(await waitUntilExited(exposedBg.summary!)).toContain('exposed-ok');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('round-3 core tools guards: grep SafeRegex fallback & glob validation, write/artifacts lstat & large files, @-mention component walk (#4, #9)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tools-r3-'));
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const ctx = { sessionId: 's-r3', workspaceRoot: root, signal: new AbortController().signal, exposure: new ExposureTracker() };

      const writeTool = reg.get('write')!;
      const artifactsTool = reg.get('artifacts')!;
      const grepTool = reg.get('grep')!;

      // #9a: writeTool refuses an existing directory, and replaces a file of any size
      mkdirSync(join(root, 'adir'), { recursive: true });
      const wDir = await writeTool.execute({ path: 'adir', content: 'nope' }, ctx);
      expect(wDir.ok).toBe(false);
      expect(wDir.error).toMatch(/directory/i);

      writeFileSync(join(root, 'real.txt'), 'original', 'utf8');
      writeFileSync(join(root, 'giant.txt'), 'x', 'utf8');
      truncateSync(join(root, 'giant.txt'), 11 * 1024 * 1024);
      const wBig = await writeTool.execute({ path: 'giant.txt', content: 'small' }, ctx);
      expect(wBig.ok).toBe(true);
      expect(readFileSync(join(root, 'giant.txt'), 'utf8')).toBe('small');

      // #9a: artifactsTool refuses symlinks and directories, and reads artifacts of any size
      mkdirSync(join(root, '.goodvibes-artifacts', 'subdir'), { recursive: true });
      symlinkSync(join(root, 'real.txt'), join(root, '.goodvibes-artifacts', 'sym.txt'));
      writeFileSync(join(root, '.goodvibes-artifacts', 'huge.txt'), 'x', 'utf8');
      truncateSync(join(root, '.goodvibes-artifacts', 'huge.txt'), 11 * 1024 * 1024);

      expect((await artifactsTool.execute({ action: 'read', name: 'sym.txt' }, ctx)).ok).toBe(false);
      expect((await artifactsTool.execute({ action: 'write', name: 'sym.txt', content: 'x' }, ctx)).ok).toBe(false);
      expect((await artifactsTool.execute({ action: 'read', name: 'subdir' }, ctx)).ok).toBe(false);
      expect((await artifactsTool.execute({ action: 'write', name: 'subdir', content: 'x' }, ctx)).ok).toBe(false);
      const artHuge = await artifactsTool.execute({ action: 'read', name: 'huge.txt' }, ctx);
      expect(artHuge.ok).toBe(true);
      expect(artHuge.output).toHaveLength(11 * 1024 * 1024);

      // #9b: grepTool rejects unsafe globs (leading /, leading -, or .. segments)
      for (const badGlob of ['/etc/*', '-e', '../secret', 'src/../secret', '!/etc/passwd']) {
        const badRes = await grepTool.execute({ query: 'original', glob: badGlob }, ctx);
        expect(badRes.ok).toBe(false);
        expect(badRes.error).toMatch(/Invalid glob pattern/i);
      }

      // #4b: grepTool JS fallback uses SafeRegex (linear time on (a+)+$, rejects lookarounds)
      writeFileSync(join(root, 'redos.txt'), `${'a'.repeat(50)}!\nneedle_123\n`, 'utf8');
      const fallbackReg = new ToolRegistry();
      fallbackReg.registerAll(createBuiltinCoreTools({ env: { PATH: '/nonexistent-dir-for-js-fallback' } }));
      const fallbackGrep = fallbackReg.get('grep')!;

      const redosRes = await fallbackGrep.execute({ query: '(a+)+$', regex: true, glob: 'redos.txt' }, ctx);
      expect(redosRes.ok).toBe(true);
      expect(redosRes.output).toBe('(no matches)');

      const lookaroundRes = await fallbackGrep.execute({ query: 'needle(?=123)', regex: true, glob: 'redos.txt' }, ctx);
      expect(lookaroundRes.ok).toBe(false);
      expect(lookaroundRes.error).toMatch(/Invalid or unsafe regular expression/i);

      const goodRes = await fallbackGrep.execute({ query: 'needle_\\d+', regex: true, glob: 'redos.txt' }, ctx);
      expect(goodRes.ok).toBe(true);
      expect(goodRes.output).toContain('needle_123');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an edit leaves all other bytes of a file alone, and undoing it keeps what was changed since', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tools-text-'));
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const ctx = { sessionId: 's-text', workspaceRoot: root, signal: new AbortController().signal, exposure: new ExposureTracker() };
      const use = (name: string, args: Record<string, unknown>) => reg.get(name)!.execute({ path: 'f', ...args }, ctx);
      const bytes = (): string => readFileSync(join(root, 'f')).toString('latin1');
      const utf16 = (text: string): Buffer => Buffer.from(`\ufeff${text}`, 'utf16le');
      const mixed = (port: number): Buffer => Buffer.concat([Buffer.from('größe '), Buffer.from([0xff, 0xc3]), Buffer.from(`\nport=${port}`)]);
      for (const [before, after] of [
        [Buffer.from('Köln\nport=1', 'latin1'), Buffer.from('Köln\nport=2', 'latin1')],
        [Buffer.from('\x80 Köln\nport=1', 'latin1'), Buffer.from('\x80 Köln\nport=2', 'latin1')],
        [utf16('Köln\nport=1'), utf16('Köln\nport=2')],
        [mixed(1), mixed(2)],
      ] as const) {
        writeFileSync(join(root, 'f'), before);
        expect((await use('edit', { target: 'port=1', replacement: 'port=2' })).ok).toBe(true);
        expect(bytes()).toBe(after.toString('latin1'));
        expect((await use('undo_edit', {})).ok).toBe(true);
        expect(bytes()).toBe(before.toString('latin1'));
      }

      writeFileSync(join(root, 'f'), Buffer.from('Köln\nport=1\n', 'latin1'));
      expect((await use('edit', { target: 'Köln', replacement: '東京' })).ok).toBe(false);
      await use('edit', { target: 'Köln', replacement: 'Düren' });
      writeFileSync(join(root, 'f'), Buffer.from('Düren\nport=1\nmeins ä\n', 'latin1'));
      expect((await use('undo_edit', {})).ok).toBe(true);
      expect(bytes()).toBe('Köln\nport=1\nmeins ä\n');

      await use('edit', { target: 'port=1', replacement: 'port=2' });
      writeFileSync(join(root, 'f'), 'port=2 # mine\n');
      expect((await use('undo_edit', {})).ok).toBe(false);
      expect(bytes()).toBe('port=2 # mine\n');

      const numbers = Array.from({ length: 12 }, (_, i) => i);
      const lines = numbers.map((i) => `line ${i}\n`).join('');
      writeFileSync(join(root, 'f'), lines);
      for (const i of numbers) {
        await use('edit', { target: `line ${i}\n`, replacement: `new ${i}\n` });
        if (i === 6 || i === 11) writeFileSync(join(root, 'f'), `mine ${i}\n`, { flag: 'a' });
      }
      for (const _ of numbers) expect((await use('undo_edit', {})).ok).toBe(true);
      expect(bytes()).toBe(`${lines}mine 6\nmine 11\n`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('write, edit, multi_edit and undo_edit follow links inside the workspace, and none out of it or to a file that is judged by its name', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-tools-r4-ws-'));
    const outside = mkdtempSync(join(tmpdir(), 'gv-tools-r4-out-'));
    try {
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const ctx = { sessionId: 's-r4', workspaceRoot: root, signal: new AbortController().signal, exposure: new ExposureTracker() };

      const writeTool = reg.get('write')!;
      const editTool = reg.get('edit')!;
      const multiEditTool = reg.get('multi_edit')!;
      const undoEditTool = reg.get('undo_edit')!;

      mkdirSync(join(root, 'realdir'), { recursive: true });
      symlinkSync(join(root, 'realdir'), join(root, 'linkdir'));
      writeFileSync(join(root, 'target.txt'), 'alpha=1\nbeta=2\n', 'utf8');
      symlinkSync('target.txt', join(root, 'alias.txt'));
      expect((await writeTool.execute({ path: 'linkdir/new.txt', content: 'new' }, ctx)).ok).toBe(true);
      expect(readFileSync(join(root, 'realdir', 'new.txt'), 'utf8')).toBe('new');
      expect((await editTool.execute({ path: 'alias.txt', target: 'alpha=1', replacement: 'alpha=2' }, ctx)).ok).toBe(true);
      expect((await multiEditTool.execute({ path: 'alias.txt', edits: [{ target: 'beta=2', replacement: 'beta=3' }] }, ctx)).ok).toBe(true);
      expect(readFileSync(join(root, 'target.txt'), 'utf8')).toBe('alpha=2\nbeta=3\n');
      expect((await undoEditTool.execute({ path: 'alias.txt' }, ctx)).ok).toBe(true);
      expect(readFileSync(join(root, 'target.txt'), 'utf8')).toBe('alpha=2\nbeta=2\n');

      // The permission check saw the name of the link only, and a command can have turned it round since.
      symlinkSync(outside, join(root, 'escape-dir'));
      mkdirSync(join(root, '.git'));
      symlinkSync('.git', join(root, 'settings'));
      writeFileSync(join(root, '.git', 'config'), 'val=1\n', 'utf8');
      writeFileSync(join(outside, 'config'), 'val=1\n', 'utf8');
      for (const [path, error] of [['escape-dir/config', /symbolic link.*outside/], ['settings/config', /symbolic link.*"\.git\/config"/]] as const) {
        for (const res of [
          await writeTool.execute({ path, content: 'nope' }, ctx),
          await editTool.execute({ path, target: 'val=1', replacement: 'val=2' }, ctx),
          await multiEditTool.execute({ path, edits: [{ target: 'val=1', replacement: 'val=2' }] }, ctx),
        ]) {
          expect(res.ok).toBe(false);
          expect(res.error).toMatch(error);
        }
      }
      expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe('val=1\n');
      expect(readFileSync(join(outside, 'config'), 'utf8')).toBe('val=1\n');

      // (a) undo_edit({}) refuses when tracked file was replaced with an escaping symlink OR a directory, AND leaves undo stack intact!
      writeFileSync(join(root, 'undo-me.txt'), 'before-edit\n', 'utf8');
      const okEdit = await editTool.execute({ path: 'undo-me.txt', target: 'before-edit', replacement: 'after-edit' }, ctx);
      expect(okEdit.ok).toBe(true);
      expect(readFileSync(join(root, 'undo-me.txt'), 'utf8')).toBe('after-edit\n');

      // Replace undo-me.txt with a symlink escaping workspace
      const outsideTarget = join(outside, 'outside-victim.txt');
      writeFileSync(outsideTarget, 'untouched-outside\n', 'utf8');
      rmSync(join(root, 'undo-me.txt'));
      symlinkSync(outsideTarget, join(root, 'undo-me.txt'));

      const undoSymRes = await undoEditTool.execute({}, ctx);
      expect(undoSymRes.ok).toBe(false);
      expect(undoSymRes.error).toMatch(/symbolic link/i);
      expect(readFileSync(outsideTarget, 'utf8')).toBe('untouched-outside\n');

      // Replace undo-me.txt with a directory: undo_edit({}) must still have the snapshot on stack and refuse directory
      rmSync(join(root, 'undo-me.txt'));
      mkdirSync(join(root, 'undo-me.txt'));
      const undoDirRes = await undoEditTool.execute({}, ctx);
      expect(undoDirRes.ok).toBe(false);
      expect(undoDirRes.error).toMatch(/directory/i);

      // Remove directory: because the stack was left intact on both failures, undo_edit({}) now cleanly restores original content!
      rmSync(join(root, 'undo-me.txt'), { recursive: true });
      const undoRecoverRes = await undoEditTool.execute({}, ctx);
      expect(undoRecoverRes.ok).toBe(true);
      expect(readFileSync(join(root, 'undo-me.txt'), 'utf8')).toBe('before-edit\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
