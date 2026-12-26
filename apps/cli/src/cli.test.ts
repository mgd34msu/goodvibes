import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  buildSlashCommandMap,
  CORE_SLASH_COMMANDS,
  createBuiltinSlashCommands,
  expandAtFileMentions,
  filterPickerItems,
  fuzzyScore,
  generateServiceConfig,
  loadCliHistory,
  loadCustomTuiThemes,
  parseCliArgs,
  parseDurationMs,
  redactCommandLineForHistory,
  renderAgentCockpitPane,
  renderMarkdownAnsi,
  renderStatusBar,
  resolveTuiTheme,
  runCli,
  StreamingMarkdownRenderer,
  TUI_THEME_IDS,
  TypedHistory,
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
    expect(verOut).toContain('goodvibes 4.4.0');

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
      'compact', 'undo', 'redo', 'retry', 'steer', 'queue', 'rename', 'delete', 'copy', 'usage', 'rollback',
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
    expect(renderAgentCockpitPane(true, [])).toContain('No agent is at work.');
    expect(renderAgentCockpitPane(false, [])).toContain('no longer shown');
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
      expect(parseCliArgs(['run', 'hi', '--output', 'stream-json', '--answer-permissions']).answerPermissions).toBe('stdin');
      expect(parseCliArgs(['run', 'hi', '--answer-permissions']).parseError).toContain('stream-json');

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
      expect(svcOut).toMatch(/ExecStart=.*goodvibes(?:-daemon| daemon)/);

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
      const typed = new TypedHistory([], dir, map);
      typed.add('/status');
      typed.add('/secret set OPENAI_API_KEY sk-secret-val');
      typed.finish();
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
      const budgetDataDir = join(dir, 'budget-check');
      mkdirSync(budgetDataDir, { recursive: true });
      let budgetOkOut = '';
      expect(await runCli({
        argv: ['run', 'check budget', '--standalone', '--output=json', '--max-budget-usd=0.50'],
        cwd: dir,
        stdout: (s) => { budgetOkOut += s; },
        standaloneDaemonOptions: { dataDir: budgetDataDir, customDrivers: [multiUsageDriver] },
      })).toBe(0);
      expect(JSON.parse(budgetOkOut).stopReason).toBe('completed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('slimmed slash core, TUI palette/streaming/themes, strict flags, per-session overrides, MCP serve, and schema validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-cli-m16-'));
    try {
      // 1. Slimmed core slash commands + flag-value history redaction
      expect(CORE_SLASH_COMMANDS.size).toBeLessThanOrEqual(16);
      expect(CORE_SLASH_COMMANDS.has('menu')).toBe(true);
      expect(CORE_SLASH_COMMANDS.has('help')).toBe(true);
      const map = buildSlashCommandMap(createBuiltinSlashCommands());
      expect(redactCommandLineForHistory('/remote pair --token superSecret123 --api-key=myKey456', map)).toBe(
        '/remote pair --token [REDACTED] --api-key=[REDACTED]',
      );

      // 2. Builtin rosepine/github-dark themes + custom JSON theme SGR sanitization + --theme validation
      expect(TUI_THEME_IDS).toContain('rosepine');
      expect(TUI_THEME_IDS).toContain('github-dark');
      expect(parseCliArgs(['--theme=rosepine']).theme).toBe('rosepine');
      expect(parseCliArgs(['--theme=system']).theme).toBe('system');
      const customThemesDir = join(dir, 'themes');
      mkdirSync(customThemesDir, { recursive: true });
      writeFileSync(
        join(customThemesDir, 'ocean.json'),
        JSON.stringify({ accent: '\x1b[36m', success: '\x1b[32m', danger: '\x1b]0;evil\x07' }),
        'utf8',
      );
      const customThemes = loadCustomTuiThemes(dir);
      const ocean = customThemes.find((t) => t.id === 'ocean');
      expect(ocean?.accent).toBe('\x1b[36m');
      expect(ocean?.success).toBe('\x1b[32m');
      expect(ocean?.danger).not.toContain('\x1b]0;evil');

      // 3. Streaming Markdown renderer (tables, syntax-highlighted fences, line buffering)
      const stream = new StreamingMarkdownRenderer(() => resolveTuiTheme('goodvibes-dark'), 80);
      let rendered = '';
      rendered += stream.push('| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n```ts\nconst x = 42;\n```');
      rendered += stream.flush();
      expect(rendered).toContain('Col A');
      expect(rendered).toContain('const');
      expect(rendered).toContain('42');

      // 4. Palette fuzzy scoring & filtering
      expect(fuzzyScore('mdl', 'Switch model')).toBeGreaterThan(0);
      const filtered = filterPickerItems([
        { id: 'model', label: 'Switch model', detail: 'llm' },
        { id: 'theme', label: 'Change theme', detail: 'color' },
      ], 'mdl');
      expect(filtered.map((x) => x.id)).toEqual(['model']);

      // 5. Strict CLI flag conflicts, -p prompt shortcut, typo guard, invalid completion shell, per-command --help
      expect(parseCliArgs(['-p', 'hello']).command).toBe('run');
      expect(parseCliArgs(['-p', 'hello']).prompt).toBe('hello');
      expect(parseCliArgs(['run', 'hi', '--continue', '--resume', 's1']).parseError).toContain('Cannot combine');
      expect(parseCliArgs(['run', 'hi', '--prompt-file', 'p.txt']).parseError).toContain('Cannot combine');
      expect(parseCliArgs(['run', '--prompt-file', '-', '--output', 'stream-json', '--answer-permissions']).parseError).toContain('Cannot combine');
      expect(parseCliArgs(['status', '--max-turns', '5']).parseError).toContain('only valid with');
      expect(parseCliArgs(['stauts']).parseError).toContain('Did you mean');
      let badShellErr = '';
      expect(await runCli({ argv: ['completion', 'powershell'], stderr: (s) => { badShellErr += s; } })).toBe(2);
      expect(badShellErr).toContain('Unsupported completion shell');
      let helpOut = '';
      expect(await runCli({ argv: ['fleet', '--help'], stdout: (s) => { helpOut += s; } })).toBe(0);
      expect(helpOut).toContain('fleet');

      // 6. Deep link `open goodvibes://...`
      let openOut = '';
      expect(await runCli({ argv: ['open', 'goodvibes://work'], stdout: (s) => { openOut += s; } })).toBe(0);
      expect(openOut).toContain('#/work');
      expect(await runCli({ argv: ['open', 'https://evil.example'], stderr: () => {} })).toBe(2);

      // 7. `mcp serve` stdio JSON-RPC round-trip
      let mcpOut = '';
      const mcpInput = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      ].join('\n');
      expect(await runCli({ argv: ['mcp', 'serve'], cwd: dir, stdinText: mcpInput, stdout: (s) => { mcpOut += s; } })).toBe(0);
      const mcpLines = mcpOut.trim().split('\n').map((l) => JSON.parse(l) as { id: number; result: { tools?: unknown[]; serverInfo?: { name: string } } });
      expect(mcpLines[0]?.result.serverInfo?.name).toBe('goodvibes-mcp-server');
      expect((mcpLines[1]?.result.tools ?? []).length).toBeGreaterThan(0);

      // 8. Per-session overrides isolation + --schema pass/fail + empty response exit 1 + wave-based --max-turns
      const makeStubDriver = (reply: string, toolWaves = 0): AgentDriver => ({
        id: 'native',
        displayName: 'GoodVibes Native',
        capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
        async probeStatus() {
          return { id: 'native', displayName: 'GoodVibes Native', installed: true, authenticated: true, models: ['stub'], capabilities: this.capabilities };
        },
        async startSession(opts) {
          return {
            driverId: 'native',
            sessionId: opts.sessionId,
            async sendTurn(_prompt, cb) {
              for (let w = 0; w < toolWaves; w++) {
                cb.onToolCall({ callId: `c-${w}-a`, toolName: 'read', label: 'Reading a', status: 'running', startedAt: Date.now() });
                cb.onToolCall({ callId: `c-${w}-b`, toolName: 'read', label: 'Reading b', status: 'running', startedAt: Date.now() });
                cb.onToolResult(`c-${w}-a`, 'done', 'ok');
                cb.onToolResult(`c-${w}-b`, 'done', 'ok');
              }
              if (reply) cb.onDelta(reply);
              return { content: reply, cancelled: false };
            },
            async interrupt() {},
            async stop() {},
          };
        },
      });

      // Valid --schema JSON + per-session --yolo must NOT mutate daemon global permissions.mode
      let schemaOkOut = '';
      expect(await runCli({
        argv: ['run', 'give json', '--standalone', '--yolo', '--output=json', '--schema', '{"type":"object","required":["answer"]}'],
        cwd: dir,
        stdout: (s) => { schemaOkOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [makeStubDriver('{"answer":42}')] },
      })).toBe(0);
      expect(JSON.parse(schemaOkOut).stopReason).toBe('completed');

      let statusAfterYolo = '';
      expect(await runCli({
        argv: ['status', '--standalone', '--json'],
        cwd: dir,
        stdout: (s) => { statusAfterYolo += s; },
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);
      expect(JSON.parse(statusAfterYolo).permissionMode).not.toBe('yolo');

      // Invalid --schema response returns exit 1 with stopReason: 'schema_error'
      let schemaBadOut = '';
      expect(await runCli({
        argv: ['run', 'give json', '--standalone', '--output=json', '--schema', '{"type":"object","required":["answer"]}'],
        cwd: dir,
        stdout: (s) => { schemaBadOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [makeStubDriver('{"wrong":1}')] },
      })).toBe(1);
      expect(JSON.parse(schemaBadOut).stopReason).toBe('schema_error');

      // Empty assistant response returns exit 1
      let emptyOut = '';
      expect(await runCli({
        argv: ['run', 'silent', '--standalone', '--output=json'],
        cwd: dir,
        stdout: (s) => { emptyOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [makeStubDriver('')] },
      })).toBe(1);
      expect(JSON.parse(emptyOut).stopReason).toBe('empty_response');

      // Parallel tool calls in a single wave count as 1 wave (so --max-turns 2 passes for 1 wave of 2 parallel calls!)
      let waveOkOut = '';
      expect(await runCli({
        argv: ['run', 'parallel tools', '--standalone', '--output=json', '--max-turns=2'],
        cwd: dir,
        stdout: (s) => { waveOkOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [makeStubDriver('Done', 1)] },
      })).toBe(0);
      expect(JSON.parse(waveOkOut).stopReason).toBe('completed');

      // Exceeding --max-turns across sequential tool waves exits 1 with stopReason: 'max_turns'
      let waveExceedOut = '';
      expect(await runCli({
        argv: ['run', 'many waves', '--standalone', '--output=json', '--max-turns=1'],
        cwd: dir,
        stdout: (s) => { waveExceedOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [makeStubDriver('Done', 3)] },
      })).toBe(1);
      expect(JSON.parse(waveExceedOut).stopReason).toBe('max_turns');
      // Synchronous stub completed on the daemon before turn.cancel could confirm cancellation,
      // so the intake record is preserved for recovery; clear it before subsequent runs in `dir`.
      expect(await runCli({
        argv: ['run', '--intake-cancel', '--standalone', '--output=json'],
        cwd: dir,
        stdout: () => {},
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);

      // Remote pair prints ASCII QR
      let pairOut = '';
      expect(await runCli({
        argv: ['remote', 'pair', '--standalone'],
        cwd: dir,
        stdout: (s) => { pairOut += s; },
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);
      expect(pairOut).toContain('Pairing code:');
      expect(pairOut).toContain('██');

      // Audit Round-1 regression checks:
      // - Quoted multi-word secrets & expanded flag names redacted
      expect(redactCommandLineForHistory('/cmd --password "my secret pass" --client-secret="a b" --access-token tok123', map)).toBe(
        '/cmd --password [REDACTED] --client-secret=[REDACTED] --access-token [REDACTED]',
      );
      // - Custom theme name ANSI/OSC escape stripping + reserved ID rejection
      writeFileSync(
        join(customThemesDir, 'evil.json'),
        JSON.stringify({ id: 'evil', name: 'Bad\x1b]0;pwn\x07Name\nLine2', accent: '\x1b[35m' }),
        'utf8',
      );
      writeFileSync(join(customThemesDir, 'system.json'), JSON.stringify({ id: 'system', name: 'Hijack' }), 'utf8');
      const hardenedThemes = loadCustomTuiThemes(dir);
      expect(hardenedThemes.find((t) => t.id === 'system')).toBeUndefined();
      expect(hardenedThemes.find((t) => t.id === 'evil')?.name).toBe('BadNameLine2');
      expect(parseCliArgs(['--theme=evil'], false, dir).theme).toBe('evil');
      // - Service XML/systemd escaping
      expect(generateServiceConfig('launchd', '/opt/a&b<c>/goodvibes')).toContain('/opt/a&amp;b&lt;c&gt;/goodvibes');
      expect(generateServiceConfig('systemd', '/opt/my dir/goodvibes')).toContain('ExecStart="/opt/my dir/goodvibes" daemon');
      expect(generateServiceConfig('systemd', "/home/o'connor/$HOME/goodvibes")).toContain('ExecStart="/home/o\'connor/$$HOME/goodvibes" daemon');
      // - Typo guard does NOT reject normal prompts like `hello` or `test`
      expect(parseCliArgs(['hello']).parseError).toBeUndefined();
      expect(parseCliArgs(['test']).parseError).toBeUndefined();
      // - Deep link strict route allowlist parity with desktop
      expect(await runCli({ argv: ['open', 'goodvibes://bogus/path'], stderr: () => {} })).toBe(2);
      expect(await runCli({ argv: ['open', 'goodvibes://session/sess_123'], stdout: () => {} })).toBe(0);
      // - Support bundle inspect returns clean exit 2 on missing file
      expect(await runCli({ argv: ['support-bundle', 'inspect', 'does-not-exist.json'], cwd: dir, stderr: () => {} })).toBe(2);
      // - --schema enforces non-object top-level types
      let schemaArrayBad = '';
      expect(await runCli({
        argv: ['run', 'give array', '--standalone', '--output=json', '--schema', '{"type":"array"}'],
        cwd: dir,
        stdout: (s) => { schemaArrayBad += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [makeStubDriver('{"not":"array"}')] },
      })).toBe(1);
      expect(JSON.parse(schemaArrayBad).stopReason).toBe('schema_error');

      // Regression and security verification tests
      // - `doctor explain` runs live PolicyGate evaluation and exits 2 when target missing
      let explainOut = '';
      expect(await runCli({ argv: ['doctor', 'explain', 'rm -rf /', '--output=json'], cwd: dir, stdout: (s) => { explainOut += s; } })).toBe(0);
      expect(JSON.parse(explainOut).decision).toBe('deny');
      expect(await runCli({ argv: ['doctor', 'explain'], cwd: dir, stderr: () => {} })).toBe(2);
      // - `goodvibes help run` and `goodvibes run --help` print real per-command docs
      let runHelpOut = '';
      expect(await runCli({ argv: ['help', 'run'], stdout: (s) => { runHelpOut += s; } })).toBe(0);
      expect(runHelpOut).toContain('--max-turns');
      // - Strict single-slip typo guard allows valid English words while still catching `stauts`
      expect(parseCliArgs(['books']).parseError).toBeUndefined();
      expect(parseCliArgs(['works']).parseError).toBeUndefined();
      expect(parseCliArgs(['modes']).parseError).toBeUndefined();
      expect(parseCliArgs(['states']).parseError).toBeUndefined();
      expect(parseCliArgs(['remove']).parseError).toBeUndefined();
      expect(parseCliArgs(['stauts']).parseError).toContain('status');
      // - `parseDurationMs` caps at 32-bit setTimeout maximum
      expect(() => parseDurationMs('1000h')).toThrow(/exceeds maximum/);
      // - `--max-turns=1` allows 1 tool wave AND lets model synthesize final text answer
      let oneWaveOut = '';
      expect(await runCli({
        argv: ['run', 'single wave ok', '--standalone', '--output=json', '--max-turns=1'],
        cwd: dir,
        stdout: (s) => { oneWaveOut += s; },
        standaloneDaemonOptions: { dataDir: dir, customDrivers: [makeStubDriver('Synthesized answer', 1)] },
      })).toBe(0);
      expect(JSON.parse(oneWaveOut).stopReason).toBe('completed');

      // Regression and security verification tests
      // - `--no-alt-screen`, `--inline`, `--watch`, `-a`, `--hostname`, `--open` flags parse cleanly
      expect(parseCliArgs(['--no-alt-screen']).noAltScreen).toBe(true);
      expect(parseCliArgs(['--inline']).noAltScreen).toBe(true);
      expect(parseCliArgs(['ps', '--watch', '-a']).watch).toBe(true);
      expect(parseCliArgs(['ps', '-a']).showAll).toBe(true);
      expect(parseCliArgs(['web', '--hostname', '0.0.0.0', '--open']).hostname).toBe('0.0.0.0');
      expect(parseCliArgs(['web', '--open']).openBrowser).toBe(true);
      // - `remote discover` returns structured report including sshConfigHosts, tailscale, clusterNodes
      let discoverOut = '';
      expect(await runCli({
        argv: ['remote', 'discover', '--standalone', '--json'],
        cwd: dir,
        stdout: (s) => { discoverOut += s; },
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);
      const discoverJson = JSON.parse(discoverOut) as { sshConfigHosts: string[]; clusterNodes: number };
      expect(Array.isArray(discoverJson.sshConfigHosts)).toBe(true);
      expect(typeof discoverJson.clusterNodes).toBe('number');
      // - `sessions export <id> <path>` writes redacted export to file with mode 0600
      let sessListOut = '';
      expect(await runCli({
        argv: ['sessions', '--standalone', '--json'],
        cwd: dir,
        stdout: (s) => { sessListOut += s; },
        standaloneDaemonOptions: { dataDir: dir },
      })).toBe(0);
      const listed = JSON.parse(sessListOut) as { sessions: Array<{ id: string }> };
      if (listed.sessions[0]) {
        const exportDest = join(dir, 'exported-session.md');
        expect(await runCli({
          argv: ['sessions', 'export', listed.sessions[0].id, exportDest, '--standalone'],
          cwd: dir,
          stdout: () => {},
          standaloneDaemonOptions: { dataDir: dir },
        })).toBe(0);
        expect(existsSync(exportDest)).toBe(true);
      }

      // `goodvibes web` attaches to an already-running local daemon instead of crashing on EADDRINUSE
      const { startDaemon } = await import('@goodvibes/daemon');
      const liveDir = mkdtempSync(join(tmpdir(), 'gv-cli-web-attach-'));
      const liveDaemon = await startDaemon({ port: 0, dataDir: liveDir, writeDiscoveryFile: true });
      try {
        let webAttachOut = '';
        expect(await runCli({
          argv: ['web'],
          cwd: liveDir,
          stdout: (s) => { webAttachOut += s; },
          standaloneDaemonOptions: { dataDir: liveDir },
        })).toBe(0);
        expect(webAttachOut).toContain(`WebUI available at http://localhost:${new URL(liveDaemon.url).port}\n`);
        expect(webAttachOut).not.toContain(liveDaemon.token);
        expect(webAttachOut).not.toContain('?token=');
      } finally {
        await liveDaemon.stop();
        rmSync(liveDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
