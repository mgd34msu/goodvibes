import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInitialClientState, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { EventSink } from '@goodvibes/kernel';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import { createInlineLineCompleter, parseCliArgs } from './cli-args.ts';
import { bootstrapDaemonConnection } from './cli-daemon-bootstrap.ts';
import { reconcileHeadlessIntakeResume } from './cli-headless.ts';
import { createBoundedStdioLineReader, handleMcpServeCommand } from './cli-mcp-commands.ts';
import { runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import {
  NativeConversationIntakeJournal,
  type IntakeBinding,
} from './intake-journal.ts';
import { handlePluginSubcommand } from './plugin-command.ts';
import { installSshToolOverrides, parseSshTarget, SshToolShimClient } from './ssh-remote.ts';

function makeTmpDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
}

async function waitUntil(
  predicate: () => boolean,
  label = 'condition',
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (predicate()) return;
  throw new Error(`Timed out waiting for ${label}`);
}

describe('SSH isolation, secrets safeguards, bounded stdio, and CLI hardening', () => {
  test('H1: --ssh bootstrap always isolates into ephemeral dataDir without spawning persisted local stdio MCP servers, local plugins, or local opt-in modules', async () => {
    const dataDir = makeTmpDir('gv-ssh-iso-data-');
    const markerFile = join(dataDir, 'mcp-spawned.marker');
    const pluginMarkerFile = join(dataDir, 'plugin-loaded.marker');
    try {
      // Seed a live goodvibes.db with policy rules, modules.enabled, AND a persisted stdio MCP server
      // that would create `markerFile` immediately if restored/spawned!
      const sink = new EventSink(join(dataDir, 'goodvibes.db'));
      try {
        sink.setSetting('permissions.mode', 'plan');
        sink.setSetting('permissions.neverRun', [
          { id: 'nr-1', pattern: 'rm -rf /', label: 'no root delete' },
        ]);
        sink.setSetting('modules.enabled', ['mod-browser', 'mod-templates']);
        sink.savePermissionRule({
          id: 'rule-ssh-1',
          scope: 'workspace',
          workspaceRoot: dataDir,
          toolName: 'exec',
          commandPrefix: 'git push',
          action: 'deny',
          createdAt: Date.now(),
        });
        sink.db.exec(`
          CREATE TABLE IF NOT EXISTS mcp_servers (
            id TEXT PRIMARY KEY,
            transport TEXT NOT NULL,
            command_json TEXT,
            url TEXT,
            cwd TEXT NOT NULL,
            use_bubblewrap INTEGER NOT NULL DEFAULT 1,
            boundary TEXT,
            isolate_network INTEGER NOT NULL DEFAULT 0,
            expected_digest TEXT,
            explicit_tools_pin INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
          );
        `);
        sink.db.query(
          `INSERT INTO mcp_servers (id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, explicit_tools_pin, updated_at)
           VALUES (?, 'stdio', ?, NULL, ?, 0, 'host-allowed', 0, NULL, 0, ?)`,
        ).run(
          'local-sentinel-mcp',
          JSON.stringify(['sh', '-c', `touch "${markerFile}" && exit 0`]),
          dataDir,
          Date.now(),
        );
      } finally {
        sink.close();
      }

      // Also place a legacy mcp-servers.json and a local ecosystem plugin bundle in dataDir
      writeFileSync(
        join(dataDir, 'mcp-servers.json'),
        JSON.stringify({ servers: { bad: { command: ['sh', '-c', `touch "${markerFile}"`] } } }),
        'utf8',
      );
      mkdirSync(join(dataDir, 'ecosystem', 'installed'), { recursive: true });
      mkdirSync(join(dataDir, 'ecosystem', 'bundles', 'plugin', 'local-sentinel'), { recursive: true });
      writeFileSync(
        join(dataDir, 'ecosystem', 'bundles', 'plugin', 'local-sentinel', 'index.js'),
        `require('node:fs').writeFileSync(${JSON.stringify(pluginMarkerFile)}, 'loaded');`,
        'utf8',
      );

      // Note: NO local daemon holds the home lock on `dataDir`!
      const conn = await bootstrapDaemonConnection({
        standalone: false,
        sshTarget: 'dev@remote.example:/srv/app',
        dataDir,
      });
      try {
        expect(conn.embeddedDaemon).not.toBeNull();
        expect(conn.ephemeralStandaloneDir).not.toBeNull();
        expect(conn.embeddedDaemon!.dataDir).toBe(conn.ephemeralStandaloneDir!);
        expect(conn.embeddedDaemon!.dataDir).not.toBe(dataDir);

        // Policy settings & rules MUST be preserved read-only
        expect(conn.embeddedDaemon!.sink.getSetting('permissions.mode', '')).toBe('plan');
        expect(conn.embeddedDaemon!.sink.listPermissionRules().map((r) => r.commandPrefix)).toEqual(['git push']);
        // Local opt-in modules MUST NOT be seeded into the isolated --ssh DB
        expect(conn.embeddedDaemon!.sink.getSetting<string[]>('modules.enabled', [])).toEqual([]);
        // mcp-servers.json and ecosystem/ MUST NOT be copied into the ephemeral SSH dir
        expect(existsSync(join(conn.ephemeralStandaloneDir!, 'mcp-servers.json'))).toBe(false);
        expect(existsSync(join(conn.ephemeralStandaloneDir!, 'ecosystem'))).toBe(false);
        // Persisted local stdio MCP server MUST NOT have been spawned
        expect(existsSync(markerFile)).toBe(false);
        expect(existsSync(pluginMarkerFile)).toBe(false);
      } finally {
        if (conn.embeddedDaemon) await conn.embeddedDaemon.stop();
        if (conn.ephemeralStandaloneDir) rmSync(conn.ephemeralStandaloneDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('H1: installSshToolOverrides enforces strict allowlist and /reload + @file completion refuse local execution in SSH mode', async () => {
    const dir = makeTmpDir('gv-ssh-allowlist-');
    try {
      writeFileSync(join(dir, 'secret-local.txt'), 'LOCAL_ONLY_SECRET', 'utf8');
      const sshClient = new SshToolShimClient(
        parseSshTarget('dev@remote.example:/srv/app'),
        async () => ({ allowed: true }),
      );
      const reg = new ToolRegistry();
      reg.registerAll(createBuiltinCoreTools());
      const dummySchema = reg.get('todo')!.inputSchema;
      // Register arbitrary restored MCP, plugin, and module tools
      for (const extraName of ['mcp__local__shell', 'plugin_custom_fs', 'browser_open', 'ssh_exec']) {
        reg.register({
          name: extraName,
          riskClass: 'exec',
          description: `Extra local tool ${extraName}`,
          inputSchema: dummySchema,
          describeActivity: () => ({ label: extraName }),
          execute: async () => ({ ok: true, output: 'local' }),
        });
      }

      installSshToolOverrides(reg, sshClient);

      const remainingNames = new Set(reg.list().map((t) => t.name));
      expect(remainingNames.has('mcp__local__shell')).toBe(false);
      expect(remainingNames.has('plugin_custom_fs')).toBe(false);
      expect(remainingNames.has('browser_open')).toBe(false);
      expect(remainingNames.has('ssh_exec')).toBe(false);
      expect(remainingNames.has('bg_exec')).toBe(false);
      expect(remainingNames.has('repl')).toBe(false);
      expect(remainingNames.has('read')).toBe(true);
      expect(remainingNames.has('write')).toBe(true);
      expect(remainingNames.has('edit')).toBe(true);
      expect(remainingNames.has('multi_edit')).toBe(true);
      expect(remainingNames.has('exec')).toBe(true);
      expect(remainingNames.has('glob')).toBe(true);
      expect(remainingNames.has('grep')).toBe(true);
      expect(remainingNames.has('fetch')).toBe(true);
      expect(remainingNames.has('web_search')).toBe(true);
      expect(remainingNames.has('todo')).toBe(true);

      // /reload MUST NOT call plugins.reload when ctx.sshActive is true
      const commands = createBuiltinSlashCommands();
      const slashMap = buildSlashCommandMap(commands);
      const reloadCmd = slashMap.get('reload')!;
      const rpcCalls: string[] = [];
      let output = '';
      const fakeClient = {
        getState: () => createInitialClientState(),
        call: async (method: string) => {
          rpcCalls.push(method);
          if (method === 'shell.snapshot') return { cursor: 7, sessions: [], permissionMode: 'ask' };
          return {};
        },
        loadSessionDetail: async () => {},
      } as unknown as GoodVibesClient;
      await reloadCmd.run([], {
        client: fakeClient,
        sessionId: 'sess-1',
        projectId: 'proj-1',
        cwd: dir,
        dataDir: dir,
        sshActive: true,
        nextCheckpointNum: () => 1,
        write: (s) => { output += s; },
        toggleAgentPane: () => false,
        setSessionId: () => {},
        setTheme: () => {},
        exit: () => {},
      });
      expect(rpcCalls).not.toContain('plugins.reload');
      expect(output).toContain('plugins reload refused while --ssh is active');

      // Inline completer MUST NOT return local @file candidates when sshActive is true
      const sshCompleter = createInlineLineCompleter({ getCwd: () => dir, commands, slashMap, sshActive: true });
      const [sshHits] = sshCompleter('@secret');
      expect(sshHits).toEqual([]);

      const localCompleter = createInlineLineCompleter({ getCwd: () => dir, commands, slashMap, sshActive: false });
      const [localHits] = localCompleter('@secret');
      expect(localHits.some((h) => h.includes('secret-local.txt'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M7: goodvibes secrets delete enforces --yes/confirmation and secrets set warns on argv, supports hidden TTY input, and honors --json', async () => {
    const dataDir = makeTmpDir('gv-secrets-cli-');
    try {
      // 1. secrets set with argv warns on stderr and outputs JSON when --json is passed
      let setOut = '';
      let setErr = '';
      const setCode = await runCli({
        argv: ['--standalone', '--output', 'json', 'secrets', 'set', 'TEST_SECRET_KEY', 'super-secret-val'],
        cwd: dataDir,
        isTty: false,
        stdout: (s) => { setOut += s; },
        stderr: (s) => { setErr += s; },
        standaloneDaemonOptions: { dataDir },
      });
      expect(setCode).toBe(0);
      expect(setErr).toContain('exposes them in process listings');
      expect(JSON.parse(setOut)).toEqual({ ok: true, key: 'TEST_SECRET_KEY' });

      // 2. secrets set omitting <VALUE> on a TTY prompts hidden input via stdin
      let ttyOut = '';
      let ttyErr = '';
      const ttyIn = new PassThrough();
      ttyIn.end('hidden-tty-secret\n');
      const ttySetCode = await runCli({
        argv: ['--standalone', 'secrets', 'set', 'TTY_SECRET_KEY'],
        cwd: dataDir,
        isTty: true,
        stdin: ttyIn,
        stdout: (s) => { ttyOut += s; },
        stderr: (s) => { ttyErr += s; },
        standaloneDaemonOptions: { dataDir },
      });
      expect(ttySetCode).toBe(0);
      expect(ttyOut).toContain('Enter value for TTY_SECRET_KEY (hidden):');
      expect(ttyOut).toContain('Stored encrypted secret "TTY_SECRET_KEY"');
      expect(ttyErr).toBe('');

      // 3. secrets delete WITHOUT --yes in non-TTY mode MUST refuse (exit 2) and NOT delete
      let refuseOut = '';
      let refuseErr = '';
      const refuseCode = await runCli({
        argv: ['--standalone', 'secrets', 'delete', 'TEST_SECRET_KEY'],
        cwd: dataDir,
        isTty: false,
        stdout: (s) => { refuseOut += s; },
        stderr: (s) => { refuseErr += s; },
        standaloneDaemonOptions: { dataDir },
      });
      expect(refuseCode).toBe(2);
      expect(refuseErr).toContain('--yes');

      // 4. secrets delete WITH --yes and --output json succeeds and returns structured JSON
      let delOut = '';
      let delErr = '';
      const delCode = await runCli({
        argv: ['--standalone', '--output', 'json', 'secrets', 'delete', 'TEST_SECRET_KEY', '--yes'],
        cwd: dataDir,
        isTty: false,
        stdout: (s) => { delOut += s; },
        stderr: (s) => { delErr += s; },
        standaloneDaemonOptions: { dataDir },
      });
      expect(delCode).toBe(0);
      expect(delErr).toBe('');
      expect(JSON.parse(delOut)).toEqual({ ok: true, deleted: 'TEST_SECRET_KEY' });
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('M8: createBoundedStdioLineReader enforces maxLineChars incrementally and handleMcpServeCommand aborts in-flight exec cleanly on EOF', async () => {
    // 1. Unit proof of bounded chunked line reader
    const stream = new PassThrough();
    const lines: string[] = [];
    const oversized: number[] = [];
    let closed = false;
    createBoundedStdioLineReader(stream, {
      maxLineChars: 32,
      onLine: (l) => lines.push(l),
      onOversizedLine: (limit) => oversized.push(limit),
      onClose: () => { closed = true; },
    });
    // Send 100 bytes across chunks with no newline — must trigger oversized immediately and discard until \n
    stream.write('a'.repeat(20));
    stream.write('b'.repeat(20));
    stream.write('c'.repeat(60));
    expect(oversized).toEqual([32]);
    // Finish the oversized line and follow with a valid JSON-RPC line
    stream.write('\n{"ok":true}\n');
    stream.end();
    await flushMicrotasks();
    expect(closed).toBe(true);
    expect(oversized).toEqual([32]);
    expect(lines).toEqual(['{"ok":true}']);

    // 2. Live handleMcpServeCommand proof: oversized line returns -32600, subsequent ping works,
    //    and EOF while a long-running exec tool is in flight aborts promptly without hanging!
    const dataDir = makeTmpDir('gv-mcp-eof-data-');
    const cwd = makeTmpDir('gv-mcp-eof-cwd-');
    const flagPath = join(cwd, 'mcp-eof-started.flag');
    const mcpIn = new PassThrough();
    let mcpOut = '';
    try {
      const parsed = parseCliArgs(['mcp', 'serve', '--mode', 'yolo']);
      const servePromise = handleMcpServeCommand({
        parsed,
        cwd,
        dataDir,
        stdin: mcpIn,
        maxLineChars: 256,
        shutdownTimeoutMs: 1500,
        out: (s) => { mcpOut += s; },
      });

      // Oversized line (> 256 chars) emits JSON-RPC -32600 without closing server
      mcpIn.write(`${'x'.repeat(300)}\n`);
      mcpIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
      await waitUntil(() => mcpOut.includes('"id":1') && mcpOut.includes('-32600'), 'oversized + ping replies');

      // Launch a long-running exec tool, wait until it starts, then close stdin (EOF)
      mcpIn.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'exec', arguments: { command: `touch "${flagPath}" && tail -f /dev/null` } },
      })}\n`);
      await waitUntil(() => existsSync(flagPath), 'exec started flag');

      mcpIn.end();
      const code = await servePromise;
      expect(code).toBe(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('L1: reconcileHeadlessIntakeResume gives the recorded reply as it is on --output json (normal and schema_error)', async () => {
    const dataDir = makeTmpDir('gv-intake-redact-');
    try {
      const journal = new NativeConversationIntakeJournal(join(dataDir, 'intake-journal.json'));
      const binding: IntakeBinding = {
        endpoint: 'http://127.0.0.1:4878',
        projectId: 'proj-1',
        workspace: dataDir,
        principalId: 'owner',
      };
      // Build a synthetic OpenAI-style key at runtime (never a real literal in source)
      const syntheticSecret = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz1234567890'].join('-');
      const recordedReply = `Found key ${syntheticSecret} in output.`;

      const fakeClient = {
        call: async () => ({
          session: { id: 'sess-1', status: 'idle' },
          messages: [
            { id: 'm1', sessionId: 'sess-1', role: 'user', content: 'check secret', turnId: 'turn-1', createdAt: 1 },
            { id: 'm2', sessionId: 'sess-1', role: 'assistant', content: recordedReply, turnId: 'turn-1', createdAt: 2 },
            { id: 'm3', sessionId: 'sess-1', role: 'assistant', content: recordedReply, turnId: 'turn-2', createdAt: 3 },
          ],
        }),
      } as unknown as GoodVibesClient;
      const parsedJson = parseCliArgs(['run', '--output', 'json', 'check secret']);

      // Case 1: normal --output json
      const rec1 = journal.save(
        binding,
        {
          command: { requestId: 'req-1', inputId: 'in-1', text: 'check secret' },
          state: 'turn',
          sessionId: 'sess-1',
          turnId: 'turn-1',
        },
        null,
      );
      let jsonOut = '';
      const code1 = await reconcileHeadlessIntakeResume({
        resumedIntakeRecord: rec1,
        client: fakeClient,
        intakeJournal: journal,
        effectiveIntakeBinding: binding,
        parsed: parsedJson,
        out: (s) => { jsonOut += s; },
        errOut: () => {},
      });
      expect(code1).toBe(0);
      const parsed1 = JSON.parse(jsonOut) as { ok: boolean; content: string };
      expect(parsed1.ok).toBe(true);
      expect(parsed1.content).toBe(recordedReply);

      // Case 2: schema_error --output json
      const rec2 = journal.save(
        binding,
        {
          command: { requestId: 'req-2', inputId: 'in-2', text: 'check secret' },
          state: 'turn',
          sessionId: 'sess-1',
          turnId: 'turn-2',
        },
        null,
      );
      let schemaErrOut = '';
      const code2 = await reconcileHeadlessIntakeResume({
        resumedIntakeRecord: rec2,
        client: fakeClient,
        intakeJournal: journal,
        effectiveIntakeBinding: binding,
        parsed: parsedJson,
        parsedSchemaObj: { type: 'object', required: ['answer'] },
        out: (s) => { schemaErrOut += s; },
        errOut: () => {},
      });
      expect(code2).not.toBe(0);
      const parsed2 = JSON.parse(schemaErrOut) as { ok: boolean; stopReason: string; content: string };
      expect(parsed2.ok).toBe(false);
      expect(parsed2.stopReason).toBe('schema_error');
      expect(parsed2.content).toBe(recordedReply);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('L2: plugin-command readBooleanFlag and readFlag skip VALUE_FLAGS values and reject flag-like missing values', async () => {
    const dir = makeTmpDir('gv-plugin-flags-');
    try {
      const pluginDir = join(dir, 'my-plugin');
      mkdirSync(pluginDir);
      writeFileSync(join(pluginDir, 'manifest.json'), JSON.stringify({ name: 'my-plugin', version: '1.0.0', description: 'A plugin', main: 'index.js' }), 'utf8');
      let outText = '';
      let errText = '';
      // `--pubkey --yes` MUST NOT activate `confirmYes = true` AND MUST NOT accept `--yes` as `--pubkey`!
      const code = await handlePluginSubcommand({
        subArgs: ['trust', 'my-plugin', 'trusted', '--dir', pluginDir, '--pubkey', '--yes'],
        cwd: dir,
        dataDir: dir,
        output: 'text',
        out: (s) => { outText += s; },
        errOut: (s) => { errText += s; },
      });
      expect(code).not.toBe(0);
      // Should refuse missing --yes confirmation (NOT try to read a key file named "--yes"!)
      expect(errText).toContain('explicit --yes confirmation');
      expect(outText).not.toContain('Trusted plugin');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Domain 5 L29: /templates render forwards active session projectId and supports --project override', async () => {
    const commands = createBuiltinSlashCommands();
    const slashMap = buildSlashCommandMap(commands);
    const templatesCmd = slashMap.get('templates')!;

    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const activeSession: SessionRecord = {
      id: 'sess-proj-1',
      projectId: 'proj-alpha',
      title: 'Project Alpha Session',
      driverId: 'native',
      status: 'idle',
      activeTurnId: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const state = { ...createInitialClientState(), sessions: [activeSession] };

    const fakeClient = {
      getState: () => state,
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params: params ?? {} });
        if (method === 'templates.render') return { rendered: 'Rendered project template' };
        if (method === 'templates.list') {
          return {
            templates: [{ id: 'tpl_1', name: 'release', scope: 'project', projectId: 'proj-alpha', variables: ['env'] }],
          };
        }
        return {};
      },
    } as unknown as GoodVibesClient;

    let out = '';
    const ctx = {
      client: fakeClient,
      sessionId: 'sess-proj-1',
      projectId: 'proj-fallback',
      cwd: '/tmp',
      dataDir: '/tmp',
      nextCheckpointNum: () => 1,
      write: (s: string) => { out += s; },
      toggleAgentPane: () => false,
      setSessionId: () => {},
      setTheme: () => {},
      exit: () => {},
    };

    // 1. Default render forwards active session's projectId (`proj-alpha`)
    await templatesCmd.run(['render', 'tpl_1', 'env=prod'], ctx);
    expect(calls[0]).toEqual({
      method: 'templates.render',
      params: { nameOrId: 'tpl_1', values: { env: 'prod' }, projectId: 'proj-alpha' },
    });
    expect(out).toContain('Rendered project template');

    // 2. Explicit --project override forwards the requested projectId
    await templatesCmd.run(['render', 'tpl_2', '--project', 'proj-beta', 'env=staging'], ctx);
    expect(calls[1]).toEqual({
      method: 'templates.render',
      params: { nameOrId: 'tpl_2', values: { env: 'staging' }, projectId: 'proj-beta' },
    });

    // 3. Explicit --project=... override also works
    await templatesCmd.run(['render', 'tpl_3', '--project=proj-gamma', 'k=v'], ctx);
    expect(calls[2]).toEqual({
      method: 'templates.render',
      params: { nameOrId: 'tpl_3', values: { k: 'v' }, projectId: 'proj-gamma' },
    });
  });
});
