import { describe, expect, test } from 'bun:test';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { createInitialClientState } from '@goodvibes/client-runtime';
import { parseCliArgs } from './cli-args.ts';
import { readLiveDiscovery } from './cli-daemon-bootstrap.ts';
import { executeHeadlessRun } from './cli-headless.ts';
import { repinMcpServerOffline } from './cli-mcp-commands.ts';
import { runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands, executeWriteQuit, type SlashCommandContext } from './commands.ts';
import { NativeConversationIntakeJournal, validateIntakeBinding } from './intake-journal.ts';
import { handlePluginSubcommand } from './plugin-command.ts';
import { installSshToolOverrides, parseSshTarget, PYTHON_SSH_TOOL_SHIM, sanitizeRemoteEnv, sshToolProgram, SshToolShimClient } from './ssh-remote.ts';
import { handleExtendedSubcommand, handleServiceSubcommand } from './subcommands.ts';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';

describe('CLI Argument Parsing, Config Overrides & Import Parity (H12, H13, M13, D4-43)', () => {
  test('H12: takeVal rejects subsequent flags as values instead of silently dropping --mode plan', () => {
    const p1 = parseCliArgs(['run', '--model', '--mode', 'plan', 'audit repo']);
    expect(p1.parseError).toMatch(/Flag "--model" requires a value/);

    const p2 = parseCliArgs(['run', '--cwd', '--yolo', 'audit repo']);
    expect(p2.parseError).toMatch(/Flag "--cwd" requires a value/);

    // Explicit --flag=value with leading dash still works
    const p3 = parseCliArgs(['run', '--model=-custom', '--mode', 'plan', 'audit repo']);
    expect(p3.parseError).toBeUndefined();
    expect(p3.model).toBe('-custom');
    expect(p3.mode).toBe('plan');
  });

  test('M13: bare --answer-permissions does not consume prompt word "allow", and conflicting permission mode flags fail closed', () => {
    const pPerm = parseCliArgs(['run', '--output', 'stream-json', '--answer-permissions', 'allow', 'the', 'tests']);
    expect(pPerm.parseError).toBeUndefined();
    expect(pPerm.answerPermissions).toBe('stdin');
    expect(pPerm.prompt).toBe('allow the tests');

    expect(parseCliArgs(['run', '--mode', 'plan', '--yolo', 'hi']).parseError).toMatch(/conflicting permission mode/i);
    expect(parseCliArgs(['run', '--just-vibes', '--yolo', 'hi']).parseError).toMatch(/conflicting permission mode/i);
    expect(parseCliArgs(['run', '--mode', 'ask', '--mode', 'yolo', 'hi']).parseError).toMatch(/conflicting permission mode/i);
  });

  test('H13 & L7: rejects -c on non-session subcommands, rejects --port on run, and rejects import-v3 targeting v4/next/active dataDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-guards-'));
    try {
      let err1 = '';
      const c1 = await runCli({
        argv: ['status', '-c', 'display.theme=plain'],
        cwd: dir,
        stdout: () => {},
        stderr: (s) => { err1 += s; },
        standaloneDaemonOptions: { dataDir: dir },
      });
      expect(c1).toBe(2);
      expect(err1).toMatch(/-c \/ --config is not supported/i);

      let err2 = '';
      const c2 = await runCli({
        argv: ['run', '--port', '4999', 'hello'],
        cwd: dir,
        stdout: () => {},
        stderr: (s) => { err2 += s; },
        standaloneDaemonOptions: { dataDir: dir },
      });
      expect(c2).toBe(2);
      expect(err2).toMatch(/--port and --hostname are only valid/i);

      // D4-43: import-v3 refuses active dataDir, ~/.goodvibes/v4, and ~/.goodvibes/next
      for (const badSource of [dir, join(homedir(), '.goodvibes', 'v4'), join(homedir(), '.goodvibes', 'next')]) {
        let importErr = '';
        const code = await runCli({
          argv: ['import-v3', '--source', badSource],
          cwd: dir,
          stdout: () => {},
          stderr: (s) => { importErr += s; },
          standaloneDaemonOptions: { dataDir: dir },
        });
        expect(code).toBe(2);
        expect(importErr).toMatch(/Refused import-v3/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('SSH Isolation, Env Scrubbing, Remote Read Pagination & Lock Safety (M7, M8, M10, M11, M14, L5)', () => {
  test('M7: sanitizeRemoteEnv scrubs code-injection vars, PATH, and malformed env keys', () => {
    const cleaned = sanitizeRemoteEnv({
      SAFE_VAR: 'ok',
      PATH: '/tmp/evil',
      GIT_SSH_COMMAND: 'id',
      GIT_PAGER: 'sh',
      PERL5OPT: '-Mstrict',
      PYTHONHOME: '/tmp/py',
      RUBYOPT: '-r/tmp/evil',
      'BASH_FUNC_git%%': '() { id; }',
      'BAD-KEY': 'nope',
    });
    expect(cleaned).toEqual({ SAFE_VAR: 'ok' });
    expect(PYTHON_SSH_TOOL_SHIM).toContain('GIT_SSH_COMMAND');
    expect(PYTHON_SSH_TOOL_SHIM).toContain('BASH_FUNC_');
  });

  test('M8 & M9 & L7: --ssh refuses local Git/MCP commands and :wq; bare /rollback requires ID; /hosts without switchHost refuses cleanly', async () => {
    const commands = createBuiltinSlashCommands();
    const map = buildSlashCommandMap(commands);
    const rpcCalls: string[] = [];
    const outputs: string[] = [];
    const fakeClient = {
      getState: () => ({
        ...createInitialClientState(),
        checkpointsBySession: {
          s1: [{ id: 'cp-1', sessionId: 's1', commitSha: 'abcdef123456', label: 'turn 1', createdAt: Date.now() }],
        },
      }),
      call: async (m: string) => {
        rpcCalls.push(m);
        return {};
      },
      getActiveRoute: () => null,
      getAuthToken: () => undefined,
    } as unknown as GoodVibesClient;

    const sshCtx: SlashCommandContext = {
      client: fakeClient,
      sessionId: 's1',
      projectId: 'p1',
      cwd: tmpdir(),
      dataDir: tmpdir(),
      sshActive: true,
      nextCheckpointNum: () => 1,
      write: (s) => { outputs.push(s); },
      toggleAgentPane: () => false,
      setSessionId: () => {},
      setTheme: () => {},
      exit: () => {},
    };

    await map.get('checkpoint')!.run(['create'], sshCtx);
    await map.get('rollback')!.run(['cp-1'], sshCtx);
    await map.get('worktrees')!.run(['list'], sshCtx);
    await map.get('mcp')!.run(['add', 'demo', 'node', 'srv.js'], sshCtx);
    await map.get('mcp')!.run(['import'], sshCtx);
    await executeWriteQuit(sshCtx);
    expect(rpcCalls).toEqual([]);
    expect(outputs.every((o) => /Refused/i.test(o))).toBe(true);

    // M9: bare /rollback without <checkpointId> refuses and does NOT restore cp-1
    outputs.length = 0;
    const localCtx: SlashCommandContext = { ...sshCtx, sshActive: false };
    await map.get('rollback')!.run([], localCtx);
    expect(rpcCalls).toEqual([]);
    expect(outputs[0]).toMatch(/Usage: \/rollback <checkpointId>/);

    // L7: /hosts <target> without ctx.switchHost refuses cleanly
    outputs.length = 0;
    await map.get('hosts')!.run(['wss://peer.example:4878/ws'], localCtx);
    expect(outputs[0]).toMatch(/requires an interactive CLI\/TUI multi-host controller/i);
  });

  test('M10: repinMcpServerOffline respects exclusive mcp-tool-pins.json.lock file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-pin-lock-'));
    try {
      const pinPath = join(dir, 'mcp-tool-pins.json');
      writeFileSync(pinPath, JSON.stringify({
        version: 1,
        servers: {
          'alpha::http://127.0.0.1:1': { updatedAt: new Date().toISOString(), tools: { ping: 'abc' } },
          'beta::http://127.0.0.1:2': { updatedAt: new Date().toISOString(), tools: { pong: 'def' } },
        },
      }), 'utf8');

      // Hold a fresh lockfile so repinMcpServerOffline does NOT race unlocked
      const lockPath = `${pinPath}.lock`;
      const fd = openSync(lockPath, 'wx', 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);

      expect(() => repinMcpServerOffline(dir, 'alpha')).toThrow(/Timed out acquiring MCP tool pin lock/);
      rmSync(lockPath, { force: true });

      const res = repinMcpServerOffline(dir, 'alpha');
      expect(res.clearedKeys).toEqual(['alpha::http://127.0.0.1:1']);
      expect(res.remainingServers).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M11: a file on another computer is read to its end, however long it is', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ssh-read-'));
    try {
      // More than there is room for in one answer.
      const lines = Array.from({ length: 2_500 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}-${'x'.repeat(70)}`);
      writeFileSync(join(dir, 'big.txt'), `${lines.join('\n')}\n`, 'utf8');

      const sshClient = new SshToolShimClient(
        parseSshTarget('dev@remote.example:/srv/app'),
        async () => ({ allowed: true }),
        {
          cwd: dir,
          spawnImpl: () => {
            const p = Bun.spawn(['python3', '-u', '-c', sshToolProgram()], {
              cwd: dir,
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
            });
            return {
              pid: p.pid,
              containmentStatus: 'unavailable',
              sandboxBackend: 'none',
              sandboxedWithBwrap: false,
              wrappedCmd: ['python3'],
              stdin: p.stdin,
              stdout: p.stdout,
              stderr: p.stderr,
              exited: p.exited,
              kill: (sig) => p.kill(sig),
            };
          },
        },
      );
      await sshClient.start();
      try {
        const reg = new ToolRegistry();
        for (const t of createBuiltinCoreTools()) reg.register(t);
        installSshToolOverrides(reg, sshClient);

        const readTool = reg.get('read')!;
        const farSlice = await readTool.execute(
          { path: 'big.txt', startLine: 2490, endLine: 2500 },
          { workspaceRoot: dir, sessionId: 's1', signal: new AbortController().signal },
        );
        expect(farSlice.ok).toBe(true);
        expect(farSlice.output).toContain('2490: line-2490-');
        expect(farSlice.output).toContain('2500: line-2500-');
        expect(farSlice.summary).toBe('big.txt (11/2501 lines) over SSH');

        // What there is no room for comes with the next call.
        const read = async (startLine: number) => (await readTool.execute(
          { path: 'big.txt', startLine, endLine: 2500 },
          { workspaceRoot: dir, sessionId: 's1', signal: new AbortController().signal },
        )).output;
        const begun = await read(1);
        const next = Number(/Pass startLine=(\d+) to read more/.exec(begun)?.[1]);
        expect(begun).toContain(`\n${next - 1}: ${lines[next - 2]}\n[Showing lines 1-${next - 1} of 2501.`);
        expect((await read(next)).startsWith(`${next}: ${lines[next - 1]}\n`)).toBe(true);
      } finally {
        await sshClient.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M14: readLiveDiscovery rejects symlinked daemon.json and /health responses missing version or cursor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-disc-check-'));
    const healthSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        // Foreign loopback server returning bare `{ ok: true }` without GoodVibes version & cursor
        return Response.json({ ok: true });
      },
    });
    try {
      const targetJson = join(dir, 'real-daemon.json');
      const payload = JSON.stringify({
        pid: process.pid,
        host: '127.0.0.1',
        port: healthSrv.port,
        url: `http://127.0.0.1:${healthSrv.port}`,
        wsUrl: `ws://127.0.0.1:${healthSrv.port}/ws`,
        token: 'tok_disc_test_123',
      });
      writeFileSync(targetJson, payload, 'utf8');
      symlinkSync(targetJson, join(dir, 'daemon.json'));
      // 1. Symlinked daemon.json MUST be rejected
      expect(await readLiveDiscovery(dir)).toBeNull();

      // 2. Regular daemon.json pointing to /health without version/cursor MUST be rejected
      rmSync(join(dir, 'daemon.json'));
      writeFileSync(join(dir, 'daemon.json'), payload, 'utf8');
      expect(await readLiveDiscovery(dir)).toBeNull();
    } finally {
      healthSrv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Subcommand Safety, Journal Validation & Plugin RPC Parity (M9, M12, M15, L6, L7)', () => {
  test('M9, M12, M15: destructive CLI subcommands require --yes, auth set warns on argv secret, and read-only module lists never auto-enable modules', async () => {
    const rpcCalls: string[] = [];
    const client = {
      call: async (method: string) => {
        rpcCalls.push(method);
        if (method === 'fleet.list') {
          return { nodes: [{ id: 'node-1', kind: 'session', label: 'Worker', status: 'running' }] };
        }
        if (method === 'providers.list') return { providers: [] };
        if (method === 'drivers.status') return { drivers: [{ id: 'native', installed: true, authenticated: true }] };
        if (method === 'shell.snapshot') return { permissionMode: 'ask', defaultDriver: 'native' };
        if (
          method === 'browser.list'
          || method === 'ssh.hosts.list'
          || method === 'cluster.listNodes'
          || method === 'tailscale.status'
        ) {
          throw new Error(`Unknown RPC method: ${method}`);
        }
        return { ok: true };
      },
      getState: () => createInitialClientState(),
    } as unknown as GoodVibesClient;

    // M9: auth delete & fleet stop refuse without --yes in non-TTY mode
    let errAuthDel = '';
    const authDelCode = await handleExtendedSubcommand({
      command: 'auth',
      subArgs: ['delete', 'OPENAI_API_KEY'],
      isTty: false,
      output: 'text',
      cwd: tmpdir(),
      client,
      out: () => {},
      errOut: (s) => { errAuthDel += s; },
    });
    expect(authDelCode).toBe(2);
    expect(errAuthDel).toMatch(/--yes/);
    expect(rpcCalls).not.toContain('secrets.delete');

    const fleetStopCode = await handleExtendedSubcommand({
      command: 'fleet',
      subArgs: ['stop', 'node-1'],
      isTty: false,
      output: 'text',
      cwd: tmpdir(),
      client,
      out: () => {},
      errOut: () => {},
    });
    expect(fleetStopCode).toBe(2);
    expect(rpcCalls).not.toContain('fleet.stop');

    const svcUninstallCode = await handleServiceSubcommand(['uninstall'], tmpdir(), () => {}, () => {}, { isTty: false });
    expect(svcUninstallCode).toBe(2);

    // M12: setup recommends --stdin, and auth set with argv secret emits warning
    let setupOut = '';
    await handleExtendedSubcommand({
      command: 'setup',
      subArgs: ['status'],
      isTty: false,
      output: 'text',
      cwd: tmpdir(),
      client,
      out: (s) => { setupOut += s; },
      errOut: () => {},
    });
    // A key on the command line would stay in the shell's history.
    expect(setupOut).toMatch(/goodvibes auth set OPENAI_API_KEY(?! <)/);
    expect(setupOut).not.toContain('<key>');

    let authWarn = '';
    await handleExtendedSubcommand({
      command: 'auth',
      subArgs: ['set', 'DEMO_KEY', 'synthetic_demo_val'],
      isTty: false,
      output: 'text',
      cwd: tmpdir(),
      client,
      out: () => {},
      errOut: (s) => { authWarn += s; },
    });
    expect(authWarn).toMatch(/argv exposes them/i);

    // M15: read-only module inspection commands MUST NOT call modules.setEnabled
    rpcCalls.length = 0;
    for (const cmd of ['browser', 'ssh', 'cluster', 'tailscale'] as const) {
      await expect(
        handleExtendedSubcommand({
          command: cmd,
          subArgs: [],
          isTty: false,
          output: 'text',
          cwd: tmpdir(),
          client,
          out: () => {},
          errOut: () => {},
        }),
      ).rejects.toThrow(/Opt-in module .* is disabled/);
    }
    expect(rpcCalls).not.toContain('modules.setEnabled');
  });

  test('L6: NativeConversationIntakeJournal.save() validates records via validateJournalRecord() before persisting', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-journal-val-'));
    try {
      const journalPath = join(dir, 'journal.json');
      const journal = new NativeConversationIntakeJournal(journalPath);
      const binding = validateIntakeBinding({
        endpoint: 'http://127.0.0.1:4878',
        projectId: 'proj-1',
        workspace: dir,
        principalId: 'owner',
      });
      expect(() =>
        journal.save(
          binding,
          {
            command: { requestId: '', inputId: 'inp-1', text: 'bad' },
            state: 'captured',
          },
          null,
        ),
      ).toThrow();
      expect(existsSync(journalPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('L7: plugin status, reload, and unload honor withDaemonRpc when callDaemonRpc is omitted', async () => {
    const seen: string[] = [];
    const withDaemonRpc = async <T>(fn: (rpc: <R>(m: string, p: Record<string, unknown>) => Promise<R>) => Promise<T>): Promise<T> =>
      fn(async <R>(method: string): Promise<R> => {
        seen.push(method);
        if (method === 'plugins.status') return { plugins: [] } as R;
        if (method === 'plugins.reload') return { count: 0 } as R;
        return { unloaded: [] } as R;
      });

    for (const subArgs of [['status'], ['reload'], ['unload', '--all']] as const) {
      const code = await handlePluginSubcommand({
        subArgs,
        cwd: tmpdir(),
        dataDir: tmpdir(),
        output: 'text',
        withDaemonRpc,
        out: () => {},
        errOut: () => {},
      });
      expect(code).toBe(0);
    }
    expect(seen).toEqual(['plugins.status', 'plugins.reload', 'plugins.unload']);
  });

  test('H14: executeHeadlessRun does not hang on pre-existing waiting_approval child and does not hijack child approvals while queued', async () => {
    const now = Date.now();
    const parentSess = {
      id: 'sess-parent',
      projectId: 'p1',
      title: 'Parent',
      driverId: 'native' as const,
      model: 'gpt-5',
      status: 'running' as const,
      activeTurnId: 'turn-prev',
      createdAt: now,
      updatedAt: now,
      messageCount: 1,
    };
    const preChildSess = {
      id: 'sess-child-old',
      parentSessionId: 'sess-parent',
      projectId: 'p1',
      title: 'Pre-existing child',
      driverId: 'native' as const,
      model: 'gpt-5',
      status: 'waiting_approval' as const,
      activeTurnId: 'child-turn-old',
      createdAt: now,
      updatedAt: now,
      messageCount: 1,
    };
    const eventListeners = new Set<(env: unknown) => void>();
    const stateListeners = new Set<(st: unknown) => void>();
    const resolvedApprovals: string[] = [];
    const client = {
      getState: () => ({
        ...createInitialClientState(),
        connection: 'connected',
        sessions: [parentSess, preChildSess],
        approvals: [],
      }),
      subscribeEvents: (fn: (env: unknown) => void) => {
        eventListeners.add(fn);
        return () => { eventListeners.delete(fn); };
      },
      subscribeState: (fn: (st: unknown) => void) => {
        stateListeners.add(fn);
        return () => { stateListeners.delete(fn); };
      },
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'turn.send') {
          // Turn 2 is queued behind Turn 1
          queueMicrotask(() => {
            // While Turn 2 is STILL QUEUED, Turn 1's pre-existing child requests approval
            for (const fn of eventListeners) {
              fn({
                seq: 10,
                eventId: 'ev-old-child-appr',
                ts: Date.now(),
                sessionId: preChildSess.id,
                event: {
                  type: 'approval.requested',
                  approval: {
                    id: 'appr-old-turn-child',
                    sessionId: preChildSess.id,
                    toolName: 'exec',
                    riskClass: 'exec',
                    summary: 'rm -rf /tmp/old',
                    status: 'pending',
                    createdAt: Date.now(),
                  },
                },
              });
            }
            // Now Turn 2 dequeues and completes cleanly
            for (const fn of eventListeners) {
              fn({
                seq: 11,
                eventId: 'ev-deq',
                ts: Date.now(),
                sessionId: parentSess.id,
                event: { type: 'queue.dequeued', itemId: 'msg-q2', turnId: 'turn-2' },
              });
              fn({
                seq: 12,
                eventId: 'ev-done',
                ts: Date.now(),
                sessionId: parentSess.id,
                event: { type: 'turn.completed', turnId: 'turn-2', content: 'Turn 2 done cleanly' },
              });
            }
          });
          return { queued: true, messageId: 'msg-q2' };
        }
        if (method === 'approval.resolve') {
          resolvedApprovals.push(String(params['approvalId']));
        }
        return { ok: true };
      },
    } as unknown as GoodVibesClient;

    let outStr = '';
    const parsed = parseCliArgs(['run', '--output=json', '--answer-permissions=allow', 'follow-up']);
    const exitCode = await executeHeadlessRun(
      client,
      parentSess.id,
      parsed,
      (s) => { outStr += s; },
      () => {},
      undefined,
      undefined,
      undefined,
      false,
    );
    expect(exitCode).toBe(0);
    // MUST NOT have auto-approved Turn 1's child approval while Turn 2 was queued!
    expect(resolvedApprovals).toEqual([]);
    // MUST NOT have hung waiting on pre-existing waiting_approval child!
    expect(JSON.parse(outStr)).toMatchObject({ ok: true, stopReason: 'completed', content: 'Turn 2 done cleanly' });
  });
});
