import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import {
  buildSlashCommandMap,
  createBuiltinSlashCommands,
  parseCliArgs,
  parseDurationMs,
  redactCommandLineForHistory,
  renderAgentCockpitPane,
  renderMarkdownAnsi,
  renderStatusBar,
  runCli,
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
      const frames = ndjsonOut.trim().split('\n').map((l) => JSON.parse(l) as { schemaVersion: number; event: { type: string } });
      expect(frames[0]!.schemaVersion).toBe(1);
      expect(frames.some((f) => f.event.type === 'turn.delta')).toBe(true);
      expect(frames.some((f) => f.event.type === 'turn.completed')).toBe(true);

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
    expect(defs.length).toBeGreaterThanOrEqual(25);
    const cmds = defs.map((c) => c.name);
    for (const req of ['agent', 'fleet', 'driver', 'model', 'mode', 'checkpoint', 'diff', 'fork', 'export', 'search', 'theme', 'secret']) {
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
});
