import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  buildSlashCommandMap,
  createBuiltinSlashCommands,
  expandAtFileMentions,
  generateServiceConfig,
  loadCliHistory,
  parseCliArgs,
  parseDurationMs,
  redactCommandLineForHistory,
  renderAgentCockpitPane,
  renderMarkdownAnsi,
  renderStatusBar,
  runCli,
  saveCliHistory,
  TUI_THEME_IDS,
} from './cli.ts';

describe('unified CLI & TUI (goodvibes + goodvibes-agent)', () => {
  test('runs headless `goodvibes run --standalone --output json|stream-json` deterministically', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-cli-'));
    const stubDriver: AgentDriver = {
      id: 'native',
      displayName: 'GoodVibes Native',
      capabilities: { streaming: true, tools: true, steer: true, rollback: true, usageProbe: false },
      async probeStatus() {
        return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['openai/gpt-4.1'], capabilities: this.capabilities };
      },
      async startSession(opts) {
        return {
          driverId: 'native',
          sessionId: opts.sessionId,
          async sendTurn(prompt, cb) {
            cb.onDelta('Headless: ');
            cb.onDelta(prompt);
            return { content: `Headless: ${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {},
        };
      },
    };

    try {
      let jsonOut = '';
      const code1 = await runCli({
        argv: ['run', 'check repo', '--standalone', '--output=json', '--timeout=30s', '--effort=high'],
        cwd: dataDir,
        stdout: (s) => { jsonOut += s; },
        standaloneDaemonOptions: { dataDir, customDrivers: [stubDriver] },
      });
      expect(code1).toBe(0);
      const parsedJson = JSON.parse(jsonOut) as { schemaVersion: number; stopReason: string; content: string };
      expect(parsedJson.schemaVersion).toBe(1);
      expect(parsedJson.stopReason).toBe('completed');
      expect(parsedJson.content).toBe('Headless: check repo');

      let ndjsonOut = '';
      const code2 = await runCli({
        argv: ['exec', 'stream me', '--standalone', '--output', 'stream-json'],
        cwd: dataDir,
        stdout: (s) => { ndjsonOut += s; },
        standaloneDaemonOptions: { dataDir, customDrivers: [stubDriver] },
      });
      expect(code2).toBe(0);
      const frames = ndjsonOut.trim().split('\n').map((l) => JSON.parse(l) as { schemaVersion: number; type?: string; event?: { type: string } });
      expect(frames[0]!.schemaVersion).toBe(1);
      expect(frames.some((f) => f.event?.type === 'turn.delta')).toBe(true);
      expect(frames.some((f) => f.event?.type === 'turn.completed')).toBe(true);
      expect(frames[frames.length - 1]?.type).toBe('TURN_RESULT');

      // Verify --prompt-file reads prompt cleanly
      const promptPath = join(dataDir, 'prompt.txt');
      writeFileSync(promptPath, 'from file prompt', 'utf8');
      let fileOut = '';
      const code3 = await runCli({
        argv: ['run', '--standalone', '--output=json', `--prompt-file=${promptPath}`],
        cwd: dataDir,
        stdout: (s) => { fileOut += s; },
        standaloneDaemonOptions: { dataDir, customDrivers: [stubDriver] },
      });
      expect(code3).toBe(0);
      expect(JSON.parse(fileOut).content).toBe('Headless: from file prompt');
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('enforces strict CLI flags, duration suffixes, exit code 2 on unknown flags, and diagnostic subcommands', async () => {
    expect(parseDurationMs('500ms')).toBe(500);
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('2m')).toBe(120_000);
    expect(parseDurationMs('1h')).toBe(3_600_000);
    expect(() => parseDurationMs('bogus')).toThrow();
    expect(() => parseDurationMs('0.1ms')).toThrow();

    expect(parseCliArgs(['--yolo=false']).parseError).toContain('does not accept a value');
    expect(parseCliArgs(['--resume=']).parseError).toContain('non-empty');
    expect(parseCliArgs(['--port=4878abc']).parseError).toContain('Invalid --port');
    expect(parseCliArgs(['--max-turns=2.5']).parseError).toContain('Invalid --max-turns');
    expect(parseCliArgs(['--theme=does-not-exist']).parseError).toContain('Invalid --theme');
    expect(parseCliArgs(['toString']).command).toBe('tui');

    let errBuf = '';
    const badCode = await runCli({
      argv: ['run', 'hi', '--unknown-flag-xyz'],
      stderr: (s) => { errBuf += s; },
    });
    expect(badCode).toBe(2);
    expect(errBuf).toContain('Unknown option');

    let verOut = '';
    expect(await runCli({ argv: ['version'], stdout: (s) => { verOut += s; } })).toBe(0);
    expect(verOut).toContain('goodvibes 4.0.0');

    let docOut = '';
    expect(await runCli({ argv: ['doctor', '--output=json'], stdout: (s) => { docOut += s; } })).toBe(0);
    expect(JSON.parse(docOut).providersCount).toBeGreaterThanOrEqual(50);

    let compOut = '';
    expect(await runCli({ argv: ['completion', 'bash'], stdout: (s) => { compOut += s; } })).toBe(0);
    expect(compOut).toContain('_goodvibes_completions');
  });

  test('exposes 25+ defineCommand slash commands, secret arg redaction, 12+ ANSI themes, and toggleable Agent cockpit', () => {
    const defs = createBuiltinSlashCommands();
    expect(defs.length).toBeGreaterThanOrEqual(55);
    const cmds = defs.map((c) => c.name);
    for (const req of [
      'agent', 'fleet', 'driver', 'model', 'mode', 'checkpoint', 'diff', 'fork', 'export', 'search', 'theme', 'secret',
      'compact', 'undo', 'redo', 'retry', 'steer', 'queue', 'rename', 'delete', 'copy', 'cost', 'rollback',
      'settings', 'permissions', 'changes', 'work', 'bug', 'hooks', 'skills', 'workflows', 'schedules',
      'channels', 'knowledge', 'templates', 'browser', 'tailscale', 'ssh', 'cluster',
    ]) {
      expect(cmds).toContain(req);
    }
    const map = buildSlashCommandMap(defs);
    expect(redactCommandLineForHistory('/secret set OPENAI_API_KEY super_secret_val extra token', map)).toBe(
      '/secret set OPENAI_API_KEY [REDACTED] [REDACTED] [REDACTED]',
    );
    expect(TUI_THEME_IDS.length).toBeGreaterThanOrEqual(13);
    expect(parseCliArgs(['--agent', '--standalone', '--just-vibes']).mode).toBe('just-vibes');
    expect(renderAgentCockpitPane(true, [])).toContain('Agent / Autonomy & Fleet Cockpit');
    expect(renderAgentCockpitPane(false, [])).toContain('collapsed');
    expect(renderMarkdownAnsi('# Heading\n```ts\nconst x = 1;\n```')).toContain('Heading');
    expect(renderStatusBar({ driverId: 'native', permissionMode: 'jev-decides', themeId: 'dracula', activeFleetCount: 2, pendingApprovals: 1, queuedCount: 0 })).toContain('GoodVibes v4');
  });

  test('supports extended flags, JSON usage-error frames, --continue error, non-TTY refusal, service units, @file expansion, and redacted history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-m12-'));
    try {
      // Flag aliases
      expect(parseCliArgs(['-v']).command).toBe('version');
      expect(parseCliArgs(['--print', '--json', 'hello world']).command).toBe('run');
      expect(parseCliArgs(['--print', '--json', 'hello world']).output).toBe('json');
      expect(parseCliArgs(['run', 'hi', '-r', 'sess1', '--working-dir', '/tmp', '-c', 'foo=42', '--max-budget-usd=1.5', '--no-color']).resumeSessionId).toBe('sess1');
      expect(parseCliArgs(['run', 'hi', '--answer-permissions']).answerPermissions).toBe('stdin');

      // JSON usage-error frame on stdout when --json is set
      let jsonErrOut = '';
      const badJsonCode = await runCli({ argv: ['--json', '--unknown-bad-flag'], stdout: (s) => { jsonErrOut += s; } });
      expect(badJsonCode).toBe(2);
      expect(JSON.parse(jsonErrOut).stopReason).toBe('usage_error');

      // Non-TTY refusal for interactive TUI
      let ttyErr = '';
      const ttyCode = await runCli({ argv: [], isTty: false, stderr: (s) => { ttyErr += s; } });
      expect(ttyCode).toBe(2);
      expect(ttyErr).toContain('goodvibes run');

      // Explicit error on --continue when no prior session exists
      let contErr = '';
      const contCode = await runCli({
        argv: ['run', 'hi', '--standalone', '--continue', '--json'],
        cwd: dir,
        stdout: (s) => { contErr += s; },
        standaloneDaemonOptions: { dataDir: dir },
      });
      expect(contCode).toBe(2);
      expect(JSON.parse(contErr).error).toContain('--continue');

      // Systemd & launchd service unit generation
      expect(generateServiceConfig('systemd')).toContain('[Service]');
      expect(generateServiceConfig('launchd')).toContain('dev.goodvibes.daemon');
      let svcOut = '';
      expect(await runCli({ argv: ['service', 'print', 'systemd'], stdout: (s) => { svcOut += s; } })).toBe(0);
      expect(svcOut).toContain('ExecStart=goodvibes daemon');

      // Extended subcommands: setup & auth
      let setupOut = '';
      expect(await runCli({ argv: ['setup', '--standalone', '--json'], cwd: dir, stdout: (s) => { setupOut += s; }, standaloneDaemonOptions: { dataDir: dir } })).toBe(0);
      expect(JSON.parse(setupOut).ok).toBe(true);

      // @file expansion + traversal block
      writeFileSync(join(dir, 'hello.txt'), 'hello world', 'utf8');
      const exp = expandAtFileMentions('Check @hello.txt and @../../etc/passwd', dir);
      expect(exp.attachedFiles).toEqual(['hello.txt']);
      expect(exp.expanded).toContain('<file path="hello.txt">');
      expect(exp.warnings.some((w) => w.includes('outside workspace root'))).toBe(true);

      // Persistent redacted history
      const map = buildSlashCommandMap(createBuiltinSlashCommands());
      saveCliHistory(dir, ['/secret set OPENAI_API_KEY sk-secret-val', '/status'], map);
      const loaded = loadCliHistory(dir);
      expect(loaded[0]).toBe('/secret set OPENAI_API_KEY [REDACTED]');
      expect(loaded[1]).toBe('/status');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces audit-verified edge cases: --print/-- parsing, symlinks, transient -c delete, non-streaming text, fleet clean, JSON RPC errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-m12-audit-'));
    try {
      // Flag parser edge cases
      const printStatus = parseCliArgs(['--print', 'status', 'of', 'repo']);
      expect(printStatus.command).toBe('run');
      expect(printStatus.prompt).toBe('status of repo');
      const dashDashStatus = parseCliArgs(['--', 'status']);
      expect(dashDashStatus.command).toBe('tui');
      expect(dashDashStatus.prompt).toBe('status');
      expect(parseCliArgs(['fleet', '--all']).showAll).toBe(true);
      expect(parseCliArgs(['run', 'hi', '--max-budget-usd=1.5abc']).parseError).toContain('Invalid --max-budget-usd');
      expect(parseCliArgs(['run', 'hi', '-c', ' =val']).parseError).toContain('Invalid --config');

      // In-workspace symlink rejection in @file mentions
      writeFileSync(join(dir, 'real.txt'), 'real content', 'utf8');
      symlinkSync(join(dir, 'real.txt'), join(dir, 'link.txt'));
      const symExp = expandAtFileMentions('Read @link.txt please', dir);
      expect(symExp.attachedFiles).toEqual([]);
      expect(symExp.warnings.some((w) => w.includes('not a regular file'))).toBe(true);

      // Non-streaming driver in text mode + transient -c permissions.mode=yolo cleanup
      const nonStreamingDriver: AgentDriver = {
        id: 'native',
        displayName: 'GoodVibes Native',
        capabilities: { streaming: false, tools: false, steer: false, rollback: false, usageProbe: false },
        async probeStatus() {
          return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
        },
        async startSession(opts) {
          return {
            driverId: 'native',
            sessionId: opts.sessionId,
            async sendTurn(prompt) {
              return { content: `NonStream: ${prompt}`, cancelled: false };
            },
            async interrupt() {},
            async stop() {},
          };
        },
      };

      let textOut = '';
      const runCode = await runCli({
        argv: ['run', 'hello', '--standalone', '--output=text', '-c', 'permissions.mode=yolo', '-c', 'permissions.mode=ask'],
        cwd: dir,
        stdout: (s) => { textOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [nonStreamingDriver] },
      });
      expect(runCode).toBe(0);
      expect(textOut).toBe('NonStream: hello\n');

      // Verify permissions.mode was cleanly deleted back to default (exists: false)
      let getOut = '';
      expect(await runCli({
        argv: ['config', 'get', 'permissions.mode', '--standalone'],
        cwd: dir,
        stdout: (s) => { getOut += s; },
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);
      const settingRes = JSON.parse(getOut) as { exists: boolean; value: unknown };
      expect(settingRes.exists).toBe(false);
      expect(settingRes.value).toBeNull();

      // Fleet --all and fleet clean
      let fleetAllOut = '';
      expect(await runCli({
        argv: ['fleet', '--all', '--standalone', '--json'],
        cwd: dir,
        stdout: (s) => { fleetAllOut += s; },
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);
      expect(Array.isArray(JSON.parse(fleetAllOut).nodes)).toBe(true);

      let fleetCleanOut = '';
      expect(await runCli({
        argv: ['fleet', 'clean', '--standalone', '--json'],
        cwd: dir,
        stdout: (s) => { fleetCleanOut += s; },
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);
      expect(typeof JSON.parse(fleetCleanOut).cleaned).toBe('number');

      // Uncaught RPC error emits structured JSON error frame and returns exit 1
      let rpcErrOut = '';
      const rpcErrCode = await runCli({
        argv: ['config', 'set', 'permissions.mode', 'invalid-mode-xyz', '--standalone', '--json'],
        cwd: dir,
        stdout: (s) => { rpcErrOut += s; },
        standaloneDaemonOptions: { dataDir: dir },
      });
      expect(rpcErrCode).toBe(1);
      const errFrame = JSON.parse(rpcErrOut) as { ok: boolean; stopReason: string; error: string };
      expect(errFrame.ok).toBe(false);
      expect(errFrame.stopReason).toBe('error');
      expect(errFrame.error).toContain('permissions.mode');

      // Multi-step cumulative turn.usage updates must NOT double-count against --max-budget-usd
      const multiUsageDriver: AgentDriver = {
        id: 'native',
        displayName: 'GoodVibes Native',
        capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
        async probeStatus() {
          return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
        },
        async startSession(opts) {
          return {
            driverId: 'native',
            sessionId: opts.sessionId,
            async sendTurn(_prompt, cb) {
              cb.onUsage?.({ inputTokens: 100, outputTokens: 50, costUsd: 0.10 });
              cb.onUsage?.({ inputTokens: 200, outputTokens: 100, costUsd: 0.20 });
              cb.onUsage?.({ inputTokens: 300, outputTokens: 150, costUsd: 0.30 });
              cb.onUsage?.({ inputTokens: 400, outputTokens: 200, costUsd: 0.40 });
              return { content: 'Within budget', cancelled: false };
            },
            async interrupt() {},
            async stop() {},
          };
        },
      };
      let budgetOkOut = '';
      expect(await runCli({
        argv: ['run', 'check budget', '--standalone', '--output=json', '--max-budget-usd=0.50'],
        cwd: dir,
        stdout: (s) => { budgetOkOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [multiUsageDriver] },
      })).toBe(0);
      expect(JSON.parse(budgetOkOut).stopReason).toBe('completed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
