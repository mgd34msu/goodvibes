// Proves: Daemon CLI `cluster`, `mcp serve`, and `record-installed-programs` honor the resolved `homeDirectory` / `GOODVIBES_HOME` rather than falling back to `os.homedir()`.
// Red when: `run.ts` omits `homeDirectory` on `cluster`, `mcp-command.ts` uses `homedir()` in `startProject` or prompt discovery, or `entrypoint.ts` resolves `record-installed-programs` from `homedir()` instead of `resolveGoodVibesHome()`.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigManager } from '@goodvibes/engine/platform/platform/config';
import { runDaemonCli } from '../../cli/run.js';
import { runMcpCommand } from '../../daemon/mcp-command.js';
import { makeOwnedTempDir } from '../helpers/owned-temp.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('R17 B-5: GOODVIBES_HOME / homeDirectory propagation in daemon CLI', () => {
  test('mcp serve uses input.homeDirectory for startProject and workspace prompt discovery instead of os.homedir()', async () => {
    const root = makeOwnedTempDir('daemon-r17-mcp-home');
    tempDirs.push(root);
    const customHome = join(root, 'custom-home');
    const daemonHome = join(customHome, '.goodvibes', 'daemon');
    const customTemplateDir = join(customHome, '.goodvibes', 'templates');
    mkdirSync(daemonHome, { recursive: true });
    mkdirSync(customTemplateDir, { recursive: true });
    writeFileSync(join(customTemplateDir, 'r17-custom-prompt.md'), '# Custom Prompt\nHello from relocated home.\n');

    const stderrLines: string[] = [];
    const outputChunks: string[] = [];
    const requests = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } }) + '\n',
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {} }) + '\n',
    ];
    const input = {
      async *[Symbol.asyncIterator]() {
        for (const chunk of requests) yield Buffer.from(chunk, 'utf8');
      },
    };
    const output = {
      write(chunk: string | Uint8Array): boolean {
        outputChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      },
    };

    const exitCode = await runMcpCommand({
      configManager: {
        get: ((key: string) => {
          if (key === 'controlPlane.host') return '127.0.0.1';
          if (key === 'controlPlane.port') return 3421;
          return undefined;
        }) as unknown as ConfigManager['get'],
      },
      daemonHomeDir: daemonHome,
      homeDirectory: customHome,
      flags: { host: undefined, port: undefined, token: 'fixture-paired-token' },
      args: ['serve'],
      workingDirectory: customHome,
      input,
      output,
      stderr: (line) => { stderrLines.push(line); },
      fetchImpl: async () => Response.json({ ok: true }),
    });

    expect(exitCode).toBe(0);
    // Starting in the relocated GOODVIBES_HOME root must be rejected as a project (using customHome, not os.homedir()).
    expect(stderrLines.some((line) => line.includes('cannot be a project'))).toBe(true);
    // Prompts list must include the template from customHome/.goodvibes/templates.
    const responses = outputChunks.join('').trim().split('\n').map((line) => JSON.parse(line) as { id?: number; result?: { prompts?: Array<{ name?: string }> } });
    const promptsResponse = responses.find((msg) => msg.id === 2);
    expect(promptsResponse?.result?.prompts?.some((prompt) => prompt.name === 'template:r17-custom-prompt')).toBe(true);
  });

  test('cluster command receives homeDirectory from GOODVIBES_HOME', async () => {
    const root = makeOwnedTempDir('daemon-r17-cluster-home');
    tempDirs.push(root);
    const customHome = join(root, 'custom-home');
    const daemonHome = join(customHome, '.goodvibes', 'daemon');
    mkdirSync(daemonHome, { recursive: true });
    // Store an operator token in the relocated daemon home so cluster status resolves target cleanly.
    writeFileSync(join(daemonHome, 'operator-token'), 'fixture-cluster-token\n', { mode: 0o600 });
    // Store a per-origin credential under customHome/.goodvibes/tui/connected-daemons.json for a remote host,
    // proving runClusterCommand received homeDirectory from runDaemonCli.
    const tuiDir = join(customHome, '.goodvibes', 'tui');
    mkdirSync(tuiDir, { recursive: true });
    writeFileSync(
      join(tuiDir, 'connected-daemons.json'),
      JSON.stringify({
        origins: {
          'http://127.0.0.1:19999': { token: 'fixture-remote-origin-token', updatedAt: Date.now() },
        },
      }),
    );

    const out: string[] = [];
    const err: string[] = [];
    const env = {
      ...process.env,
      GOODVIBES_HOME: customHome,
      GOODVIBES_DAEMON_HOME: daemonHome,
      HOME: customHome,
    } as NodeJS.ProcessEnv;

    // Without a listening daemon, cluster status against --host http://127.0.0.1:19999 should fail on connection (not missing token),
    // proving the token was found in customHome/.goodvibes/tui/connected-daemons.json via homeDirectory.
    const code = await runDaemonCli(['cluster', 'status', '--host', 'http://127.0.0.1:19999', '--json'], {
      env,
      cwd: root,
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n')) as { ok: boolean; code?: string; error?: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.code).not.toBe('no-token');
  });

  test('record-installed-programs writes installed-programs.json inside GOODVIBES_HOME rather than os.homedir()', () => {
    const root = makeOwnedTempDir('daemon-r17-record-programs');
    tempDirs.push(root);
    const customHome = join(root, 'relocated-home');
    mkdirSync(customHome, { recursive: true });

    const entrypoint = join(import.meta.dir, '../../cli/entrypoint.ts');
    const env: NodeJS.ProcessEnv = { ...process.env, GOODVIBES_HOME: customHome };
    delete env['GOODVIBES_DAEMON_HOME'];

    const proc = Bun.spawnSync([process.execPath, entrypoint, 'record-installed-programs'], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    expect(proc.exitCode).toBe(0);
    const recordedFile = join(customHome, '.goodvibes', 'daemon', 'program-hashes.json');
    expect(existsSync(recordedFile)).toBe(true);
    const content = JSON.parse(readFileSync(recordedFile, 'utf8')) as Record<string, unknown>;
    expect(typeof content).toBe('object');
  });
});
