import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { EventEnvelope, ShellSnapshot } from '@goodvibes/contracts';
import { EventSink } from '@goodvibes/kernel';
import { parseCliArgs } from './cli-args.ts';
import { bootstrapDaemonConnection, isDisallowedSshDriverSetting } from './cli-daemon-bootstrap.ts';
import { executeHeadlessRun } from './cli-headless.ts';
import { handleDaemonManagementCommand, handleDoctorCommand } from './cli-management-commands.ts';
import { runCli } from './cli.ts';
import { buildSlashCommandMap, createBuiltinSlashCommands } from './commands.ts';
import { handlePluginSubcommand } from './plugin-command.ts';
import type { LineTerminal } from './program-login.ts';
import { PROGRAM_OVER_SSH } from './tui/setting-switches.ts';
import { expandAtFileMentions } from './mentioned-files.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMinimalSnapshot(): ShellSnapshot {
  return {
    cursor: 1,
    permissionMode: 'jev-decides',
    defaultDriver: 'native',
    providerDrivers: {},
    drivers: [],
    projects: [],
    sessions: [],
    approvals: [],
    fleet: [],
    previews: [],
  };
}

function makeSlashCtx(input: {
  readonly client: GoodVibesClient;
  readonly sshActive?: boolean | undefined;
  readonly write: (s: string) => void;
}) {
  return {
    client: input.client,
    sessionId: 'sess-1',
    projectId: 'proj-1',
    cwd: process.cwd(),
    ...(input.sshActive !== undefined ? { sshActive: input.sshActive } : {}),
    write: input.write,
    toggleAgentPane: () => false,
    setSessionId: () => {},
    setTheme: () => {},
    nextCheckpointNum: () => 1,
    exit: () => {},
  };
}

describe('CLI surface hardening regressions (H1, H2, M1-M3, L1-L3, L10)', () => {
  test('H1: isDisallowedSshDriverSetting and --ssh CLI / slash / ephemeral daemon enforce native-only drivers', async () => {
    expect(isDisallowedSshDriverSetting('drivers.default', 'native')).toBe(false);
    expect(isDisallowedSshDriverSetting('drivers.default', 'claude-code')).toBe(true);
    expect(isDisallowedSshDriverSetting('drivers.providers', {})).toBe(false);
    expect(isDisallowedSshDriverSetting('drivers.providers', { anthropic: 'native' })).toBe(false);
    expect(isDisallowedSshDriverSetting('drivers.providers', { anthropic: 'claude-code' })).toBe(true);
    expect(isDisallowedSshDriverSetting('drivers.providers', 'claude-code')).toBe(true);
    expect(isDisallowedSshDriverSetting('drivers.acp.command', 'acp')).toBe(true);
    expect(isDisallowedSshDriverSetting('model.default', 'anthropic/claude-sonnet-4-6')).toBe(false);

    // 1. CLI refuses -c drivers.providers={"anthropic":"claude-code"} with --ssh
    let cliErr = '';
    const cliCode = await runCli({
      argv: ['--ssh', 'user@example.com', '-c', 'drivers.providers={"anthropic":"claude-code"}'],
      isTty: true,
      stdout: () => {},
      stderr: (s) => { cliErr += s; },
    });
    expect(cliCode).toBe(2);
    expect(cliErr).toMatch(/drivers\.providers/);

    // 2. Slash /settings set drivers.providers refuses non-native values under --ssh
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mockClient = {
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return {};
      },
      getState: () => makeMinimalSnapshot(),
    } as unknown as GoodVibesClient;
    let slashOut = '';
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    await slashMap.get('settings')!.run(
      ['set', 'drivers.providers', '{"anthropic":"claude-code"}'],
      makeSlashCtx({ client: mockClient, sshActive: true, write: (s) => { slashOut += s; } }),
    );
    expect(slashOut).toBe(`${PROGRAM_OVER_SSH}\n`);
    expect(calls.length).toBe(0);

    // 3. Ephemeral --ssh daemon strips persisted drivers.default & drivers.providers and disables non-native drivers
    const sourceDir = makeTempDir('gv-h1-src-');
    try {
      const srcSink = new EventSink(join(sourceDir, 'goodvibes.db'));
      srcSink.setSetting('drivers.default', 'claude-code');
      srcSink.setSetting('drivers.providers', { anthropic: 'claude-code', openai: 'codex' });
      srcSink.setSetting('model.default', 'anthropic/claude-sonnet-4-6');
      srcSink.close();

      const conn = await bootstrapDaemonConnection({
        standalone: false,
        sshTarget: 'user@example.com',
        dataDir: sourceDir,
        standaloneDaemonOptions: { managedPolicy: null },
      });
      try {
        expect(conn.embeddedDaemon).not.toBeNull();
        const daemon = conn.embeddedDaemon!;
        expect(daemon.sink.getSetting('drivers.default', 'native')).toBe('native');
        expect(daemon.sink.getSetting('drivers.providers', {})).toEqual({});
        expect(daemon.sink.getSetting('model.default', '')).toBe('anthropic/claude-sonnet-4-6');

        const claude = daemon.drivers.get('claude-code');
        expect(claude).toBeDefined();
        const status = await claude!.probeStatus();
        expect(status.installed).toBe(false);
        expect(status.authenticated).toBe(false);
        await expect(
          claude!.startSession({ sessionId: 'sess-ssh', cwd: sourceDir }),
        ).rejects.toThrow(/--ssh works only with GoodVibes' own agent/);
      } finally {
        await conn.embeddedDaemon?.stop();
        if (conn.ephemeralStandaloneDir) {
          rmSync(conn.ephemeralStandaloneDir, { recursive: true, force: true });
        }
      }

      // 4. --standalone combined with --ssh MUST STILL enforce gv-ssh-client-* isolation and native-only drivers
      const standaloneSshConn = await bootstrapDaemonConnection({
        standalone: true,
        sshTarget: 'user@example.com',
        dataDir: sourceDir,
        standaloneDaemonOptions: { dataDir: sourceDir, managedPolicy: null },
      });
      try {
        expect(standaloneSshConn.embeddedDaemon).not.toBeNull();
        expect(standaloneSshConn.ephemeralStandaloneDir).not.toBeNull();
        expect(standaloneSshConn.ephemeralStandaloneDir!).not.toBe(sourceDir);
        expect(standaloneSshConn.ephemeralStandaloneDir!).toContain('gv-ssh-client-');

        const daemon = standaloneSshConn.embeddedDaemon!;
        expect(daemon.sink.getSetting('drivers.default', 'native')).toBe('native');
        expect(daemon.sink.getSetting('drivers.providers', {})).toEqual({});
        expect(daemon.sink.getSetting('model.default', '')).toBe('anthropic/claude-sonnet-4-6');

        // External drivers MUST be fail-closed stubs even when standalone: true
        const claude = daemon.drivers.get('claude-code');
        expect(claude).toBeDefined();
        const status = await claude!.probeStatus();
        expect(status.installed).toBe(false);
        expect(status.authenticated).toBe(false);
        await expect(
          claude!.startSession({ sessionId: 'sess-standalone-ssh', cwd: sourceDir }),
        ).rejects.toThrow(/--ssh works only with GoodVibes' own agent/);

        // Mutating ephemeral SSH daemon settings MUST NOT mutate the live sourceDir database
        daemon.sink.setSetting('model.default', 'ephemeral-only-model');
        const verifySrcSink = new EventSink(join(sourceDir, 'goodvibes.db'));
        try {
          expect(verifySrcSink.getSetting('drivers.default', '')).toBe('claude-code');
          expect(verifySrcSink.getSetting('model.default', '')).toBe('anthropic/claude-sonnet-4-6');
        } finally {
          verifySrcSink.close();
        }
      } finally {
        await standaloneSshConn.embeddedDaemon?.stop();
        if (standaloneSshConn.ephemeralStandaloneDir) {
          rmSync(standaloneSshConn.ephemeralStandaloneDir, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  test('H2 (CLI & slash): plugin providers without displayName render safely without TypeError', async () => {
    const pluginProviders = [
      {
        id: 'acme-custom',
        name: 'Acme Custom (plugin:acme)',
        configured: true,
        defaultModels: ['acme/model-1'],
      },
      {
        id: 'bare-plugin',
        configured: false,
        defaultModels: [],
      },
    ];
    const mockClient = {
      call: async (method: string) => {
        if (method === 'providers.list') return { providers: pluginProviders };
        return {};
      },
      getState: () => makeMinimalSnapshot(),
    } as unknown as GoodVibesClient;

    // 1. CLI `goodvibes providers`
    let cliOut = '';
    const mgmtRes = await handleDaemonManagementCommand({
      parsed: parseCliArgs(['providers']),
      cwd: process.cwd(),
      wsUrl: 'ws://127.0.0.1:4878/ws',
      client: mockClient,
      snapshot: makeMinimalSnapshot(),
      out: (s) => { cliOut += s; },
      errOut: () => {},
    });
    expect(mgmtRes).toEqual({ kind: 'handled', exitCode: 0 });
    expect(cliOut).toContain('acme-custom');
    expect(cliOut).toContain('Acme Custom (plugin:acme)');
    expect(cliOut).toContain('bare-plugin');

    // 2. Slash `/providers acme` (line mode)
    let slashOut = '';
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());
    await slashMap.get('providers')!.run(
      ['acme'],
      makeSlashCtx({ client: mockClient, write: (s) => { slashOut += s; } }),
    );
    expect(slashOut).toContain('acme-custom');
    expect(slashOut).toContain('Acme Custom (plugin:acme)');
  });

  test('M1: handleDaemonManagementCommand preserves undefined isTty so sessions export checks stdout.isTTY and sessions resume checks stdin&&stdout', async () => {
    const ansiTranscript = 'hello \x1b[31mred\x1b[0m \x1b]52;c;ZGF0YQ==\x07world';
    const mockClient = {
      call: async (method: string) => {
        if (method === 'session.export') return { content: ansiTranscript };
        if (method === 'session.detail') return { session: { id: 'sess-1', driverId: 'native', status: 'idle', title: 't' } };
        return {};
      },
      getState: () => makeMinimalSnapshot(),
    } as unknown as GoodVibesClient;

    const origStdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const origStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    try {
      // Case A: non-TTY stdin + TTY stdout => `sessions export` MUST strip ANSI
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      let exportOut = '';
      const expRes = await handleDaemonManagementCommand({
        parsed: parseCliArgs(['sessions', 'export', 'sess-1']),
        cwd: process.cwd(),
        wsUrl: 'ws://127.0.0.1:4878/ws',
        client: mockClient,
        snapshot: makeMinimalSnapshot(),
        out: (s) => { exportOut += s; },
        errOut: () => {},
      });
      expect(expRes).toEqual({ kind: 'handled', exitCode: 0 });
      expect(exportOut).not.toContain('\x1b');
      expect(exportOut).toContain('hello red world');

      // Case B: TTY stdin + non-TTY stdout => `sessions resume` MUST NOT enter interactive TUI
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      let resumeOut = '';
      const resumeRes = await handleDaemonManagementCommand({
        parsed: parseCliArgs(['sessions', 'resume', 'sess-1']),
        cwd: process.cwd(),
        wsUrl: 'ws://127.0.0.1:4878/ws',
        client: mockClient,
        snapshot: makeMinimalSnapshot(),
        out: (s) => { resumeOut += s; },
        errOut: () => {},
      });
      expect(resumeRes).toEqual({ kind: 'handled', exitCode: 0 });
      expect(resumeOut).toContain('goodvibes --resume sess-1');
    } finally {
      if (origStdinTty) Object.defineProperty(process.stdin, 'isTTY', origStdinTty);
      if (origStdoutTty) Object.defineProperty(process.stdout, 'isTTY', origStdoutTty);
    }
  });

  test('M2: plugin trust supports qualified <kind>:<id> with --dir and fails closed on malformed manifests under --yes', async () => {
    const dir = makeTempDir('gv-m2-');
    try {
      const dataDir = join(dir, 'data');
      const pluginDir = join(dir, 'acme-plugin');
      mkdirSync(pluginDir, { recursive: true });
      writeFileSync(
        join(pluginDir, 'manifest.json'),
        JSON.stringify({
          name: 'acme',
          version: '1.0.0',
          description: 'Acme plugin',
          main: 'index.js',
          capabilities: ['register.panel'],
        }),
      );
      writeFileSync(join(pluginDir, 'index.js'), 'export default {};\n');

      // 1. Qualified `plugin:acme` with enterprise allowlist containing bare `acme` succeeds
      let out1 = '';
      let err1 = '';
      const code1 = await handlePluginSubcommand({
        subArgs: ['trust', 'plugin:acme', 'limited', '--dir', pluginDir, '--json'],
        cwd: dir,
        dataDir,
        output: 'json',
        managedPolicy: {
          schemaVersion: 1,
          organization: 'TestOrg',
          lockedSettings: { 'plugins.allowed': ['acme'] },
        },
        out: (s) => { out1 += s; },
        errOut: (s) => { err1 += s; },
      });
      expect(code1).toBe(0);
      expect(err1).toBe('');
      expect(JSON.parse(out1).ok).toBe(true);

      // 2. Qualified `skill:my-skill` with goodvibes-bundle.json succeeds, wrong kind fails
      const skillDir = join(dir, 'my-skill');
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'goodvibes-bundle.json'),
        JSON.stringify({
          schemaVersion: 1,
          kind: 'skill',
          id: 'my-skill',
          version: '1.0.0',
          name: 'My Skill',
          description: 'A test skill',
          author: 'tester',
          capabilities: { runtime: [], tools: [], hooks: [], configDomains: [], channels: [] },
        }),
      );
      writeFileSync(join(skillDir, 'SKILL.md'), '# Skill\n');

      let out2 = '';
      const code2 = await handlePluginSubcommand({
        subArgs: ['trust', 'skill:my-skill', 'limited', '--dir', skillDir, '--json'],
        cwd: dir,
        dataDir,
        output: 'json',
        managedPolicy: null,
        out: (s) => { out2 += s; },
        errOut: () => {},
      });
      expect(code2).toBe(0);
      expect(JSON.parse(out2).ok).toBe(true);

      let outWrongKind = '';
      const codeWrongKind = await handlePluginSubcommand({
        subArgs: ['trust', 'hook-pack:my-skill', 'limited', '--dir', skillDir, '--json'],
        cwd: dir,
        dataDir,
        output: 'json',
        managedPolicy: null,
        out: (s) => { outWrongKind += s; },
        errOut: () => {},
      });
      expect(codeWrongKind).toBe(1);
      expect(JSON.parse(outWrongKind).code).toBe('manifest_name_mismatch');

      // 3. Malformed manifest.json MUST fail closed even with --yes
      const badDir = join(dir, 'bad-plugin');
      mkdirSync(badDir, { recursive: true });
      writeFileSync(join(badDir, 'manifest.json'), '{ malformed json');
      let outBad = '';
      const codeBad = await handlePluginSubcommand({
        subArgs: ['trust', 'acme', 'trusted', '--dir', badDir, '--yes', '--json'],
        cwd: dir,
        dataDir,
        output: 'json',
        managedPolicy: null,
        out: (s) => { outBad += s; },
        errOut: () => {},
      });
      expect(codeBad).toBe(1);
      expect(JSON.parse(outBad).code).toBe('invalid_manifest');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('M3: headless run does not cancel broadcast plugin.prompt on a shared daemon, but cancels prompts owned by its session or isolated daemon', async () => {
    const runWithPrompt = async (opts: {
      readonly isolatedDaemon: boolean;
      readonly promptSessionId?: string | undefined;
    }): Promise<Array<{ method: string; params: Record<string, unknown> }>> => {
      const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      let listener: ((env: EventEnvelope) => void) | null = null;
      const mockClient = {
        subscribeEvents: (fn: (env: EventEnvelope) => void) => {
          listener = fn;
          return () => { listener = null; };
        },
        subscribeState: () => () => {},
        call: async (method: string, params: Record<string, unknown>) => {
          rpcCalls.push({ method, params });
          if (method === 'turn.send') {
            queueMicrotask(() => {
              listener?.({
                seq: 2,
                eventId: 'ev-2',
                ts: Date.now(),
                ...(opts.promptSessionId ? { sessionId: opts.promptSessionId } : {}),
                event: {
                  type: 'plugin.prompt',
                  promptId: 'prompt-123',
                  pluginId: 'demo-plugin',
                  kind: 'confirm',
                  prompt: 'Approve external plugin action?',
                  ...(opts.promptSessionId ? { sessionId: opts.promptSessionId } : {}),
                },
              } as unknown as EventEnvelope);
              listener?.({
                seq: 3,
                eventId: 'ev-3',
                ts: Date.now(),
                sessionId: 'sess-headless',
                event: {
                  type: 'turn.started',
                  sessionId: 'sess-headless',
                  turnId: 'turn-1',
                  driverId: 'native',
                  userMessageId: 'u-1',
                  assistantMessageId: 'a-1',
                },
              });
              listener?.({
                seq: 4,
                eventId: 'ev-4',
                ts: Date.now(),
                sessionId: 'sess-headless',
                event: {
                  type: 'turn.completed',
                  sessionId: 'sess-headless',
                  turnId: 'turn-1',
                  content: 'done',
                  assistantMessageId: 'a-1',
                },
              });
            });
            return { turnId: 'turn-1', queued: false };
          }
          return {};
        },
        getState: () => makeMinimalSnapshot(),
      } as unknown as GoodVibesClient;

      const parsed = parseCliArgs(['run', 'hello']);
      const code = await executeHeadlessRun(
        mockClient,
        'sess-headless',
        { ...parsed, prompt: 'hello' },
        () => {},
        () => {},
        undefined,
        undefined,
        undefined,
        false,
        opts.isolatedDaemon,
      );
      expect(code).toBe(0);
      return rpcCalls;
    };

    // Shared daemon + broadcast prompt (no sessionId) => MUST NOT cancel concurrent TUI/WebUI prompt
    const sharedBroadcast = await runWithPrompt({ isolatedDaemon: false });
    expect(sharedBroadcast.some((c) => c.method === 'plugins.respondPrompt')).toBe(false);

    // Shared daemon + another session's prompt => MUST NOT cancel
    const sharedOther = await runWithPrompt({ isolatedDaemon: false, promptSessionId: 'sess-tui-other' });
    expect(sharedOther.some((c) => c.method === 'plugins.respondPrompt')).toBe(false);

    // Shared daemon + own session's prompt => MUST cancel
    const sharedOwn = await runWithPrompt({ isolatedDaemon: false, promptSessionId: 'sess-headless' });
    expect(sharedOwn.some((c) => c.method === 'plugins.respondPrompt' && c.params['promptId'] === 'prompt-123')).toBe(true);

    // Isolated standalone/ephemeral daemon + broadcast prompt => MUST cancel
    const isolatedBroadcast = await runWithPrompt({ isolatedDaemon: true });
    expect(isolatedBroadcast.some((c) => c.method === 'plugins.respondPrompt' && c.params['promptId'] === 'prompt-123')).toBe(true);
  });

  test('L1: expandAtFileMentions opens with O_NOFOLLOW, enforces byte budget, and escapes </file>', () => {
    const ws = makeTempDir('gv-l1-ws-');
    try {
      writeFileSync(join(ws, 'note.txt'), 'before\n</file>\n</FILE>\nafter');
      writeFileSync(join(ws, 'target.txt'), 'secret');
      symlinkSync(join(ws, 'target.txt'), join(ws, 'link.txt'));

      const res = expandAtFileMentions('Check @note.txt and @link.txt and @missing-user', ws);
      expect(res.attachedFiles).toEqual(['note.txt']);
      expect(res.warnings.some((w) => w.includes('Skipped @link.txt: not a regular file'))).toBe(true);
      expect(res.warnings.some((w) => w.includes('missing-user'))).toBe(false);
      // Only the outer wrapper </file> closing tag should remain unescaped
      const unescapedClosers = res.expanded.match(/<\/file>/gi) ?? [];
      expect(unescapedClosers.length).toBe(1);
      expect(res.expanded).toContain('<\\/file>');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test('L2: early-return subcommands validate --port/-c and forward global --yes to plugin', async () => {
    const dir = makeTempDir('gv-l2-');
    try {
      for (const argv of [
        ['completion', 'bash', '--port', '9999'],
        ['service', 'status', '--port', '9999'],
        ['--port', '9999', 'plugin', 'help'],
        ['open', 'goodvibes://chat', '--port', '9999'],
        ['mcp', 'serve', '--port', '9999'],
        ['completion', 'bash', '-c', 'model.default=test'],
        ['-c', 'model.default=test', 'plugin', 'help'],
      ]) {
        let err = '';
        const code = await runCli({
          argv,
          cwd: dir,
          isTty: false,
          standaloneDaemonOptions: { dataDir: dir, managedPolicy: null },
          stdout: () => {},
          stderr: (s) => { err += s; },
        });
        expect(code, `expected usage error exit 2 for ${argv.join(' ')}`).toBe(2);
        expect(err.length).toBeGreaterThan(0);
      }

      // Global --yes BEFORE `plugin` is forwarded so `goodvibes --yes plugin trust acme trusted` succeeds
      const pluginDir = join(dir, 'acme');
      mkdirSync(pluginDir);
      writeFileSync(join(pluginDir, 'manifest.json'), JSON.stringify({ name: 'acme', version: '1.0.0', description: 'A plugin', main: 'index.js' }), 'utf8');
      writeFileSync(join(pluginDir, 'index.js'), 'export default () => {};\n', 'utf8');
      let trustOut = '';
      let trustErr = '';
      const trustCode = await runCli({
        argv: ['--yes', 'plugin', 'trust', 'acme', 'trusted', '--dir', pluginDir, '--json'],
        cwd: dir,
        standaloneDaemonOptions: { dataDir: dir, managedPolicy: null },
        stdout: (s) => { trustOut += s; },
        stderr: (s) => { trustErr += s; },
      });
      expect(trustErr).toBe('');
      expect(trustCode).toBe(0);
      expect(JSON.parse(trustOut).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('L3: doctor explain classifies delegate/delegate_wait/undo_edit accurately and omits targetPaths for exec/bg_exec', async () => {
    const dir = makeTempDir('gv-l3-');
    try {
      const runExplain = async (expr: string) => {
        let out = '';
        const code = await handleDoctorCommand({
          parsed: parseCliArgs(['doctor', 'explain', ...expr.split(' '), '--json']),
          cwd: dir,
          dataDir: dir,
          out: (s) => { out += s; },
          errOut: () => {},
        });
        expect(code).toBe(0);
        return JSON.parse(out) as {
          toolName: string;
          riskClass: string;
          decision: string;
          reason: string;
        };
      };

      const del = await runExplain('delegate review');
      expect(del.toolName).toBe('delegate');
      expect(del.riskClass).toBe('exec');

      const delWait = await runExplain('delegate_wait child-1');
      expect(delWait.toolName).toBe('delegate_wait');
      expect(delWait.riskClass).toBe('read');

      const undo = await runExplain('undo_edit src/app.ts');
      expect(undo.toolName).toBe('undo_edit');
      expect(undo.riskClass).toBe('write');

      // `exec /bin/ls` must NOT be rejected as an out-of-workspace file targetPath
      const execLs = await runExplain('exec /bin/ls');
      expect(execLs.toolName).toBe('exec');
      expect(execLs.riskClass).toBe('exec');
      expect(execLs.reason).not.toMatch(/outside workspace/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('L10 (slash): /login passes remote: true to auth.subscription.start when sshActive is true', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const mockClient = {
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return { flowId: 'flow-1', authorizationUrl: 'https://example.test/auth', verificationUri: 'https://example.test/device', userCode: 'ABCD' };
      },
      getState: () => makeMinimalSnapshot(),
    } as unknown as GoodVibesClient;
    const slashMap = buildSlashCommandMap(createBuiltinSlashCommands());

    const lines: LineTerminal = {
      write: () => {},
      ask: async () => undefined,
      askYesNo: async () => undefined,
      choose: async () => undefined,
      untilStopped: (work) => work(new AbortController().signal),
      isClosed: () => true,
      isRemote: () => false,
    };
    const ctx = { ...makeSlashCtx({ client: mockClient, sshActive: true, write: () => {} }), lines };
    await slashMap.get('login')!.run(['openai-codex'], ctx);
    await slashMap.get('login')!.run(['github-copilot'], ctx);
    const starts = calls.filter(({ method }) => method === 'auth.subscription.start');
    expect(starts.map(({ params }) => params)).toEqual([
      { provider: 'openai-codex', remote: true },
      { provider: 'github-copilot', remote: true },
    ]);
  });
});
