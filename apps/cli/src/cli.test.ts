import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import { createBuiltinSlashCommands, parseCliArgs, renderAgentCockpitPane, runCli } from './cli.ts';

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
        argv: ['run', 'check repo', '--standalone', '--output', 'json'],
        cwd: dataDir,
        stdout: (s) => { jsonOut += s; },
        standaloneDaemonOptions: { dataDir, customDrivers: [stubDriver] },
      });
      expect(code1).toBe(0);
      expect(JSON.parse(jsonOut).content).toBe('Headless: check repo');

      let ndjsonOut = '';
      const code2 = await runCli({
        argv: ['run', 'stream me', '--standalone', '--output', 'stream-json'],
        cwd: dataDir,
        stdout: (s) => { ndjsonOut += s; },
        standaloneDaemonOptions: { dataDir, customDrivers: [stubDriver] },
      });
      expect(code2).toBe(0);
      const frames = ndjsonOut.trim().split('\n').map((l) => JSON.parse(l) as { event: { type: string } });
      expect(frames.some((f) => f.event.type === 'turn.delta')).toBe(true);
      expect(frames.some((f) => f.event.type === 'turn.completed')).toBe(true);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('exposes defineCommand slash commands and toggleable Agent/Autonomy cockpit pane', () => {
    const cmds = createBuiltinSlashCommands().map((c) => c.name);
    expect(cmds).toContain('agent');
    expect(cmds).toContain('fleet');
    expect(cmds).toContain('driver');
    expect(cmds).toContain('checkpoint');
    expect(parseCliArgs(['--agent', '--standalone']).agentPane).toBe(true);
    expect(renderAgentCockpitPane(true, [])).toContain('Agent / Autonomy & Fleet Cockpit');
    expect(renderAgentCockpitPane(false, [])).toContain('collapsed');
  });
});
