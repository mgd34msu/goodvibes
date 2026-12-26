import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import { createBuiltinCoreTools, ToolRegistry } from '@goodvibes/tools-core';
import {
  CURSOR_MARKER,
  exitCodeForStopReason,
  extractCursorMarkerPosition,
  InlineViewportRenderer,
  NativeConversationIntakeJournal,
  NativeIntakeJournalError,
  parseCliArgs,
  parseSshTarget,
  runCli,
  sanitizeRemoteEnv,
  sanitizeTerminalPlainText,
  sshToolProgram,
  SshToolShimClient,
  validateIntakeBinding,
  validatePtyOpenOptions,
  type IntakeBinding,
} from './cli.ts';
import { installSshToolOverrides } from './ssh-remote.ts';

function createEchoStubDriver(): AgentDriver {
  return {
    id: 'native',
    displayName: 'Echo Stub',
    capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'Echo Stub',
        installed: true,
        authenticated: true,
        models: ['openai/gpt-4.1'],
        capabilities: this.capabilities,
      };
    },
    async startSession(opts) {
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn(prompt, cb) {
          const reply = `echo:${prompt}`;
          cb.onDelta(reply);
          return { content: reply, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

describe('Accessible mode, Headless Intake Recovery & --omit-accumulated', () => {
  test('InlineViewportRenderer enforces ANSI-free linear append-only output and anti-smuggling cursor marker', () => {
    const out: string[] = [];
    const renderer = new InlineViewportRenderer({ accessible: true, write: (c) => out.push(c) });
    renderer.renderInline([`\x1b[31mHello\x1b[0m${CURSOR_MARKER} world`]);
    // Duplicate identical frame emits nothing
    renderer.renderInline([`\x1b[31mHello\x1b[0m${CURSOR_MARKER} world`]);
    expect(out.length).toBe(1);
    expect(out[0]).toBe('Hello world\n');
    expect(out[0]).not.toContain('\x1b');

    // Smuggling check: split ANSI sequence across CURSOR_MARKER must still be stripped cleanly
    const smuggled = extractCursorMarkerPosition([`ok \x1b[${CURSOR_MARKER}31mred`]);
    expect(smuggled.lines[0]).not.toContain('\x1b');
    expect(smuggled.cursor).toEqual({ row: 0, col: 3 });
    expect(sanitizeTerminalPlainText('a\u202eb\x1b]8;;https://x\x07c')).toBe('abc');

    // Non-accessible `--inline` preserves SGR colors, blocks ALL escape smuggling across CURSOR_MARKER (CSI/OSC/DCS/RIS), and tracks cursor row offset accurately
    expect(extractCursorMarkerPosition([`ok \x1b[${CURSOR_MARKER}2J`], true).lines[0]).not.toContain('\x1b[2J');
    expect(extractCursorMarkerPosition([`ok \x1b${CURSOR_MARKER}[2J`], true).lines[0]).not.toContain('\x1b');
    expect(extractCursorMarkerPosition([`ok \x1b${CURSOR_MARKER}]52;c;YQ==\x1b\\`], true).lines[0]).not.toContain('\x1b');
    expect(extractCursorMarkerPosition(['\x1bc\x1bP1$r\x1b\\hello'], true).lines[0]).toBe('hello');
    const inlineOut: string[] = [];
    const inlineRenderer = new InlineViewportRenderer({ accessible: false, write: (c) => inlineOut.push(c) });
    inlineRenderer.renderInline(['\x1b[32mstatus\x1b[0m', `> ${CURSOR_MARKER}abc`, 'footer']);
    inlineRenderer.renderInline(['\x1b[32mstatus2\x1b[0m', `> ${CURSOR_MARKER}abcd`, 'footer']);
    expect(inlineOut[0]).toContain('\x1b[32mstatus\x1b[0m');
    // Second repaint moves up 1 row (from cursor row 1), NOT 3 rows into scrollback!
    expect(inlineOut[1]).toContain('\x1b[1A\r\x1b[J');
  });

  test('NativeConversationIntakeJournal enforces credential-free binding, CAS concurrency, and status transitions', () => {
    expect(() =>
      validateIntakeBinding({
        endpoint: 'http://user:pass@127.0.0.1:4878',
        projectId: 'p',
        workspace: '/tmp/w',
        principalId: 'owner',
      }),
    ).toThrow(NativeIntakeJournalError);
    expect(() =>
      validateIntakeBinding({
        endpoint: 'http://127.0.0.1:4878?token=secret',
        projectId: 'p',
        workspace: '/tmp/w',
        principalId: 'owner',
      }),
    ).toThrow(NativeIntakeJournalError);
    expect(() =>
      validateIntakeBinding({
        endpoint: 'ftp://127.0.0.1',
        projectId: 'p',
        workspace: '/tmp/w',
        principalId: 'owner',
      }),
    ).toThrow(NativeIntakeJournalError);

    const dir = mkdtempSync(join(tmpdir(), 'gv-mf-intake-'));
    try {
      const journal = new NativeConversationIntakeJournal(join(dir, 'intake.json'));
      const binding: IntakeBinding = {
        endpoint: 'http://127.0.0.1:4878',
        projectId: 'demo',
        workspace: dir,
        principalId: 'owner',
      };

      expect(journal.inspectStatus(binding).status).toBe('recorded');

      const rec = journal.save(
        binding,
        {
          command: { requestId: 'req-1', inputId: 'inp-1', text: 'Run tests' },
          state: 'captured',
          stage: 'routing',
          route: null,
          reason: null,
        },
        null,
      );
      expect(rec.state).toBe('captured');
      expect(journal.inspectStatus(binding)).toMatchObject({ status: 'pending', nextStep: 'retry', notSent: true });

      // Duplicate insert on same binding fails CAS with conflict
      expect(() =>
        journal.save(
          binding,
          {
            command: { requestId: 'req-2', inputId: 'inp-2', text: 'Other' },
            state: 'captured',
          },
          null,
        ),
      ).toThrow(NativeIntakeJournalError);

      // Transition to processing -> inspectStatus recommends resume
      journal.save(binding, { command: rec.command, state: 'processing', stage: 'deciding' }, 'req-1');
      expect(journal.inspectStatus(binding)).toMatchObject({ status: 'unknown', nextStep: 'resume' });

      // Mismatched inputId cannot remove
      expect(() => journal.remove(binding, 'req-1', 'wrong-inp')).toThrow(NativeIntakeJournalError);
      expect(journal.remove(binding, 'req-1', 'inp-1')).toBe(true);
      expect(journal.get(binding)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Exit code taxonomy
    expect(exitCodeForStopReason('completed')).toBe(0);
    expect(exitCodeForStopReason('invalid-input')).toBe(2);
    expect(exitCodeForStopReason('budget_exceeded')).toBe(3);
    expect(exitCodeForStopReason('timeout')).toBe(124);
    expect(exitCodeForStopReason('cancelled')).toBe(130);
    expect(exitCodeForStopReason('error')).toBe(1);
  });

  test('CLI parses --accessible, --theme auto, intake recovery conflicts, and executes --intake-status / --intake-retry / --omit-accumulated', async () => {
    const acc = parseCliArgs(['--accessible']);
    expect(acc.accessible).toBe(true);
    expect(acc.noAltScreen).toBe(true);
    expect(acc.noColor).toBe(true);

    const autoTheme = parseCliArgs(['--theme', 'auto']);
    expect(autoTheme.parseError).toBeUndefined();
    expect(autoTheme.theme).toBe('auto');

    // Mutually exclusive intake flags rejected with parseError
    expect(parseCliArgs(['run', '--intake-status', '--intake-retry']).parseError).toContain('Cannot combine');
    // Intake recovery combined with replacement prompt rejected
    expect(parseCliArgs(['run', '--intake-retry', 'new prompt']).parseError).toContain('replacement prompt');

    // End-to-end intake-status + intake-retry + --omit-accumulated in isolated workspace
    const dir = mkdtempSync(join(tmpdir(), 'gv-mf-cli-'));
    try {
      const dataDir = join(dir, 'data');
      const wsDir = join(dir, 'ws');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(wsDir, { recursive: true });
      const journal = new NativeConversationIntakeJournal(join(dataDir, 'headless-intake-journal.json'));
      const binding: IntakeBinding = {
        endpoint: 'http://127.0.0.1:4878',
        projectId: basename(wsDir),
        workspace: wsDir,
        principalId: process.env['USER'] ?? process.env['USERNAME'] ?? 'owner',
      };
      journal.save(
        binding,
        {
          command: { requestId: 'req-recover', inputId: 'inp-recover', text: 'recovered prompt' },
          state: 'captured',
        },
        null,
      );

      // 1. --intake-status reports pending/retry
      const statusOut: string[] = [];
      const statusCode = await runCli({
        argv: ['run', '--intake-status', '--output', 'json'],
        cwd: wsDir,
        stdout: (s) => statusOut.push(s),
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [createEchoStubDriver()] },
      });
      expect(statusCode).toBe(0);
      const statusJson = JSON.parse(statusOut.join('')) as { intake: { status: string; nextStep: string } };
      expect(statusJson.intake.status).toBe('pending');
      expect(statusJson.intake.nextStep).toBe('retry');

      // 2. --intake-retry replays captured prompt, honors --omit-accumulated, and clears journal on completion
      const retryOut: string[] = [];
      const retryCode = await runCli({
        argv: ['run', '--intake-retry', '--standalone', '--output', 'stream-json', '--omit-accumulated'],
        cwd: wsDir,
        stdout: (s) => retryOut.push(s),
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [createEchoStubDriver()] },
      });
      expect(retryCode).toBe(0);
      const frames = retryOut.join('').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      const deltaFrame = frames.find((f) => (f['event'] as Record<string, unknown> | undefined)?.['type'] === 'turn.delta');
      expect(deltaFrame).toBeDefined();
      expect((deltaFrame!['event'] as Record<string, unknown>)['accumulated']).toBeUndefined();
      const resultFrame = frames.find((f) => f['type'] === 'TURN_RESULT');
      expect(resultFrame?.['content']).toBe('echo:recovered prompt');
      expect(journal.get(binding)).toBeUndefined();

      // 3. --intake-retry MUST reject an already-dispatched `processing` record (exit 2)
      journal.save(
        binding,
        {
          command: { requestId: 'req-inflight', inputId: 'inp-inflight', text: 'already sent' },
          state: 'processing',
        },
        null,
      );
      const badRetryCode = await runCli({
        argv: ['run', '--intake-retry', '--standalone', '--output', 'json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [createEchoStubDriver()] },
      });
      expect(badRetryCode).toBe(2);

      // 4. Starting a brand-new run while an in-flight intake exists surfaces CAS conflict as exit 3 (`native-unknown`)!
      const conflictOut: string[] = [];
      const conflictCode = await runCli({
        argv: ['run', 'concurrent prompt', '--standalone', '--output', 'json'],
        cwd: wsDir,
        stdout: (s) => conflictOut.push(s),
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [createEchoStubDriver()] },
      });
      expect(conflictCode).toBe(3);
      expect(JSON.parse(conflictOut.join(''))['stopReason']).toBe('native-unknown');

      // 5. --intake-cancel clears the in-flight record cleanly
      const cancelCode = await runCli({
        argv: ['run', '--intake-cancel', '--output', 'json'],
        cwd: wsDir,
        stdout: () => {},
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [createEchoStubDriver()] },
      });
      expect(cancelCode).toBe(0);
      expect(journal.get(binding)).toBeUndefined();

      // 6. --intake-resume reconciles an already-completed session WITHOUT re-dispatching a duplicate turn!
      let sendCount = 0;
      const countingDriver: AgentDriver = {
        ...createEchoStubDriver(),
        async startSession(opts) {
          return {
            driverId: 'native',
            sessionId: opts.sessionId,
            async sendTurn(prompt, cb) {
              sendCount += 1;
              const reply = `echo:${prompt}`;
              cb.onDelta(reply);
              return { content: reply, cancelled: false };
            },
            async interrupt() {},
            async stop() {},
          };
        },
      };
      const firstRunOut: string[] = [];
      const firstRunCode = await runCli({
        argv: ['run', 'idempotent check', '--standalone', '--output', 'json'],
        cwd: wsDir,
        stdout: (s) => firstRunOut.push(s),
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [countingDriver] },
      });
      expect(firstRunCode).toBe(0);
      expect(sendCount).toBe(1);
      const completedSessionId = (JSON.parse(firstRunOut.join('')) as { sessionId: string }).sessionId;

      // Simulate a client crash right before removing the intake journal record
      journal.save(
        binding,
        {
          command: { requestId: 'req-done', inputId: 'inp-done', text: 'idempotent check' },
          sessionId: completedSessionId,
          state: 'turn',
        },
        null,
      );
      const resumeOut: string[] = [];
      const resumeCode = await runCli({
        argv: ['run', '--intake-resume', '--standalone', '--output', 'json'],
        cwd: wsDir,
        stdout: (s) => resumeOut.push(s),
        stderr: () => {},
        standaloneDaemonOptions: { dataDir, port: 0, customDrivers: [countingDriver] },
      });
      expect(resumeCode).toBe(0);
      expect(sendCount).toBe(1); // ZERO duplicate turn dispatch!
      const resumeJson = JSON.parse(resumeOut.join('')) as { stopReason: string; content: string };
      expect(resumeJson.stopReason).toBe('native-recorded');
      expect(resumeJson.content).toBe('echo:idempotent check');
      expect(journal.get(binding)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ssh Remote Tool Execution, Option-Injection Defense & Local Policy Gate', () => {
  test('parseSshTarget handles host/user/IPv6/ssh:// and blocks option-injection attacks', () => {
    expect(parseSshTarget('devbox')).toEqual({ host: 'devbox', destination: 'devbox' });
    expect(parseSshTarget('alice@devbox:/srv/app')).toEqual({
      user: 'alice',
      host: 'devbox',
      remoteCwd: '/srv/app',
      destination: 'alice@devbox',
    });
    expect(parseSshTarget('[2001:db8::1]:/work')).toEqual({
      host: '2001:db8::1',
      remoteCwd: '/work',
      destination: '2001:db8::1',
    });
    expect(parseSshTarget('ssh://bob@prod.internal:2222/opt/repo')).toEqual({
      user: 'bob',
      host: 'prod.internal',
      port: 2222,
      remoteCwd: '/opt/repo',
      destination: 'bob@prod.internal',
    });

    // Option injection & percent-encoded control character defenses
    expect(() => parseSshTarget('-oProxyCommand=id')).toThrow();
    expect(() => parseSshTarget('-baduser@host')).toThrow();
    expect(() => parseSshTarget('user@-badhost')).toThrow();
    expect(() => parseSshTarget('host;rm -rf /')).toThrow();
    expect(() => parseSshTarget('ssh://alice@host/tmp%0aid')).toThrow();
    expect(parseCliArgs(['--ssh', '-oProxyCommand=whoami']).parseError).toBeDefined();
  });

  test('sanitizeRemoteEnv strips injection vars and validatePtyOpenOptions bounds dimensions', () => {
    const clean = sanitizeRemoteEnv({
      PATH: '/usr/bin',
      LD_PRELOAD: '/tmp/evil.so',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      NODE_OPTIONS: '--require /tmp/evil.js',
      BASH_ENV: '/tmp/evil.sh',
      GIT_SSH_COMMAND: 'evil',
      PERL5OPT: '-Mstrict',
      APP_MODE: 'dev',
    });
    expect(clean['PATH']).toBeUndefined();
    expect(clean['APP_MODE']).toBe('dev');
    expect(clean['LD_PRELOAD']).toBeUndefined();
    expect(clean['DYLD_INSERT_LIBRARIES']).toBeUndefined();
    expect(clean['NODE_OPTIONS']).toBeUndefined();
    expect(clean['BASH_ENV']).toBeUndefined();
    expect(clean['GIT_SSH_COMMAND']).toBeUndefined();
    expect(clean['PERL5OPT']).toBeUndefined();

    expect(() => validatePtyOpenOptions({ cols: 5000 })).toThrow();
    expect(() => validatePtyOpenOptions({ command: 'x'.repeat(10_000) })).toThrow();
    expect(() => validatePtyOpenOptions({ cols: 120, rows: 40, command: 'bash' })).not.toThrow();
  });

  test('SshToolShimClient enforces local policy before wire transmission and runs real Python shim confinement', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-mf-ssh-'));
    try {
      writeFileSync(join(dir, 'hello.txt'), 'remote-ok\n', 'utf8');
      const pythonBin = Bun.which('python3');
      expect(pythonBin).not.toBeNull();

      let allowNext = true;
      const client = new SshToolShimClient(
        parseSshTarget(`devbox:${dir}`),
        async (tool) => ({ allowed: allowNext, reason: allowNext ? undefined : `blocked ${tool}` }),
        {
          cwd: dir,
          spawnImpl: () =>
            spawnContainedProcess([pythonBin!, '-u', '-c', sshToolProgram()], {
              cwd: dir,
              sandboxPolicy: 'host',
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
            }),
        },
      );

      await client.start();
      try {
        const readRes = (await client.invokeTool('read', { path: 'hello.txt' })) as { lines: string[] };
        expect(readRes.lines).toEqual(['remote-ok', '']);

        // Local policy refusal MUST block before sending any frame to the remote shim
        allowNext = false;
        await expect(client.invokeTool('exec', { command: 'echo should-not-run' })).rejects.toThrow('denied locally');

        // Remote `.goodvibes/` confinement rejects direct, nested, case-insensitive, AND intermediate symlink escapes
        allowNext = true;
        mkdirSync(join(dir, '.goodvibes', 'worktrees', 'wt1', '.goodvibes'), { recursive: true });
        writeFileSync(join(dir, '.goodvibes', 'secrets.enc'), 'top-secret', 'utf8');
        writeFileSync(join(dir, '.goodvibes', 'worktrees', 'wt1', '.goodvibes', 'secrets.enc'), 'nested-secret', 'utf8');
        symlinkSync(join(dir, '.goodvibes'), join(dir, 'sneaky-link'));

        await expect(client.invokeTool('read', { path: '.goodvibes/secrets.enc' })).rejects.toThrow();
        await expect(client.invokeTool('read', { path: '.GoodVibes/secrets.enc' })).rejects.toThrow();
        await expect(client.invokeTool('read', { path: '.goodvibes/worktrees/wt1/.goodvibes/secrets.enc' })).rejects.toThrow();
        await expect(client.invokeTool('read', { path: 'sneaky-link/secrets.enc' })).rejects.toThrow();
        await expect(client.invokeTool('write', { path: 'sneaky-link/pwn.txt', content: 'x', change: '1' })).rejects.toThrow('symlink');
        expect(existsSync(join(dir, '.goodvibes', 'pwn.txt'))).toBe(false);

        // Real `edit`, `find`, and `pty_open`/`pty_write`/`pty_read`/`pty_resize`/`pty_close` work cleanly
        const registry = new ToolRegistry();
        registry.registerAll(createBuiltinCoreTools());
        installSshToolOverrides(registry, client);
        const edited = await registry.get('edit')!.execute(
          { path: 'hello.txt', target: 'remote-ok', replacement: 'remote-edited' },
          { sessionId: 's-ssh', workspaceRoot: dir, signal: new AbortController().signal },
        );
        expect(edited.output).toBe('Updated hello.txt (1 replacement)');
        expect(readFileSync(join(dir, 'hello.txt'), 'utf8')).toBe('remote-edited\n');

        const findRes = (await client.invokeTool('find', { path: '.', pattern: '*.txt' })) as { files: string[] };
        expect(findRes.files).toContain('hello.txt');
        expect(findRes.files.some((f) => f.includes('.goodvibes'))).toBe(false);

        const ptyRes = (await client.invokeTool('pty_open', { argv: ['/bin/sh', '-c', 'echo pty-alive'], cols: 80, rows: 24 })) as { ptyId: string };
        expect(ptyRes.ptyId).toMatch(/^pty-\d+$/);
        await client.invokeTool('pty_resize', { ptyId: ptyRes.ptyId, cols: 100, rows: 30 });
        const ptyOut = (await client.invokeTool('pty_read', { ptyId: ptyRes.ptyId, timeoutMs: 500 })) as { data: string; exited: boolean };
        expect(ptyOut.data).toContain('pty-alive');
        // Second pty_read after child exit MUST return cleanly without unhandled EIO error!
        const ptyAfterExit = (await client.invokeTool('pty_read', { ptyId: ptyRes.ptyId, timeoutMs: 100 })) as { data: string; exited: boolean };
        expect(typeof ptyAfterExit.data).toBe('string');
        await client.invokeTool('pty_close', { ptyId: ptyRes.ptyId });
      } finally {
        await client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
