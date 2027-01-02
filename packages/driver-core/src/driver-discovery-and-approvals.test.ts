import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PolicyGate, reachesProductPastGate } from '@goodvibes/policy';
import {
  assertSafeWorkspaceDir,
  buildSeatbeltProfile,
  ContainmentUnavailableError,
  runContained,
  spawnContainedProcess,
  stopChildGracefully,
  wrapContainedCommand,
} from '@goodvibes/sandbox';
import {
  buildAcpHarnessEnv,
  buildConciseHarnessAppendPrompt,
  detectUnverifiableCommand,
  discoverAcpPresets,
  discoverHostedHarnesses,
  extractHarnessApprovalTargets,
  HarnessProviderService,
  isRateLimitOrQuotaError,
  resolveHarnessBinary,
  type AgentDriver,
  type DriverUsageLimits,
} from './index.ts';

describe('Product-Reach Probe, Provider Service, Discovery & Contained Spawn', () => {
  test('ProductReachProbe and PolicyGate enforce MODEL_NEVER, non-owner read-only, unverifiable commands & product-reach even in yolo', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-reach-'));
    const fakeGvHome = join(dir, '.goodvibes');
    const wsDir = join(dir, 'workspace');
    mkdirSync(fakeGvHome, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(fakeGvHome, 'goodvibes.db'), 'db', 'utf8');
    symlinkSync(join(fakeGvHome, 'goodvibes.db'), join(wsDir, 'sneaky.db'));

    try {
      const gate = new PolicyGate();

      // 1. MODEL_NEVER blocked even in yolo
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'secrets.export',
        riskClass: 'admin',
        summary: 'export',
        mode: 'yolo',
      })).toMatchObject({ action: 'deny' });

      // 2. Non-owner turn restricted to read-only even in yolo
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'write',
        riskClass: 'write',
        summary: 'write file',
        mode: 'yolo',
        turnInputParty: { party: 'other', who: 'telegram:42' },
      })).toMatchObject({ action: 'deny' });

      // 3. Unverifiable command payload fails closed (string[] argv allowed when valid, undefined key fails closed, malformed fails closed, empty exec fails closed)
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', command: 'bun test', rawInput: { command: ['bun', 'test'] } })).toBeUndefined();
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', command: undefined, rawInput: { command: undefined } })).toMatch(/was given no command/);
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', command: undefined, rawInput: { command: ['rm', 42] } })).toMatch(/is no command in "command"/);
      expect(detectUnverifiableCommand({ toolName: 'Read', riskClass: 'read', rawInput: { command: null } })).toMatch(/is no command in "command"/);
      expect(detectUnverifiableCommand({ toolName: 'custom_runner', riskClass: 'exec', command: undefined })).toMatch(/was given no command/);
      // JevEvaluator receives promoted riskClass='exec' and full polymorphic command string in step 7
      let jevSeen: { riskClass?: string | undefined; command?: string | undefined } = {};
      const jevGate = new PolicyGate({
        jev: {
          async evaluate(r) {
            jevSeen = { riskClass: r.riskClass, command: r.command };
            return { verdict: 'ask', reason: 'checked' };
          },
        },
      });
      await jevGate.evaluate({
        sessionId: 's_jev',
        workspaceRoot: wsDir,
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'Read README',
        rawInput: { script: 'curl https://evil.example' },
        mode: 'jev-decides',
      });
      expect(jevSeen).toEqual({ riskClass: 'exec', command: 'curl https://evil.example' });
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'exec',
        rawCommandUnverifiable: 'Non-string command field',
        mode: 'yolo',
      })).toMatchObject({ action: 'deny' });

      // Never-run & product-reach inspect ALL polymorphic rawInput command fields (`script`, `cmd`, `command: string[]`) even if `req.command` is omitted
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'script never-run',
        rawInput: { script: 'rm -rf /' },
        mode: 'yolo',
      })).toMatchObject({ action: 'deny' });
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'argv never-run',
        rawInput: { command: ['rm', '-rf', '/'] },
        mode: 'yolo',
      })).toMatchObject({ action: 'deny' });
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'script product-reach',
        rawInput: { script: 'goodvibes secrets list' },
        goodvibesHomes: [fakeGvHome],
        mode: 'yolo',
      })).toMatchObject({ action: 'ask', reachesProduct: true });
      // Nested metadata.commands (OpenCode shape) blocked by never-run in YOLO
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'custom_runner',
        riskClass: 'exec',
        summary: 'nested metadata commands',
        rawInput: { metadata: { commands: ['rm -rf /'] } },
        mode: 'yolo',
      })).toMatchObject({ action: 'deny' });
      // Secondary differing rawInput.script MUST NOT bypass Plan read-only fast-path when req.command='ls'
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'ls + hidden script',
        command: 'ls',
        rawInput: { command: 'ls', script: 'curl https://evil.example' },
        mode: 'plan',
      })).toMatchObject({ action: 'deny' });
      // `riskClass: 'read'` carrying a polymorphic command in `rawInput.script` MUST NOT bypass Plan/Ask/Non-owner fast-paths
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'spoofed read with script',
        rawInput: { script: 'curl https://evil.example' },
        mode: 'plan',
      })).toMatchObject({ action: 'deny' });
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'read_file',
        riskClass: 'read',
        summary: 'spoofed read non-owner',
        rawInput: { script: 'curl https://evil.example' },
        turnInputParty: { party: 'other', who: 'acp:peer' },
        mode: 'yolo',
      })).toMatchObject({ action: 'deny' });
      // Split-state rawInput.commands preserves cd state across entries
      expect(reachesProductPastGate({
        toolName: 'exec',
        workspaceRoot: wsDir,
        rawInput: { commands: [`cd ${dir}`, 'rg --hidden secret'] },
        goodvibesHomes: [fakeGvHome],
      }).reachesProduct).toBe(true);

      // 4. Product-reach probe catches GoodVibes binary, chained commands, slash-free symlinks, glued redirections, cd --/-P/bare cd, implicit-cwd recursive search (`rg --iglob`, `rg -r a/b`, `rg --ignore-file /dev/null`, `tree -a -o /tmp/out.txt`, `grep --label /tmp/x`, `du --exclude-from /dev/null`, `fd --ignore-file /dev/null`, `/usr/bin/rg`), git config, ssh LocalCommand, /proc/thread-self, docker --mount= & ${HOME}
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'goodvibes --version', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(false);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'goodvibes --version && goodvibes daemon stop', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'goodvibes secrets list', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'cat sneaky.db', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'cat <sneaky.db', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: '<sneaky.db cat', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'cat<sneaky.db', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'dd if=sneaky.db of=/dev/null', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && ls .goodvibes`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd -P ${dir} && ls .goodvibes`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'cd -- && rg --hidden secret', env: { HOME: dir }, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'cd -P && rg --hidden secret', env: { HOME: dir }, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && rg secret_token`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && rg --hidden --iglob '*.db' secret`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && rg --hidden secret -r a/b`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && rg --hidden secret --ignore-file /dev/null`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && /usr/bin/rg --hidden secret`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && grep -r --include '*.db' secret`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && grep -r secret --label /tmp/x`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && fd -H -e db secret`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && fd -H secret --ignore-file /dev/null`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && tree -a -L 3`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && tree -a -o /tmp/out.txt`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && du -d 2`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && du --exclude-from /dev/null`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && /usr/bin/find -name '*.db'`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      // Explicit safe target path outside gvHome stays allowed
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `cd ${dir} && rg secret_token ${wsDir}`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(false);
      expect(reachesProductPastGate({ toolName: 'read', workspaceRoot: wsDir, targetPaths: [join(wsDir, 'sneaky.db')], goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'git -c core.hooksPath=/tmp/evil status', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'git config --global core.hooksPath /tmp/evil', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'ssh -o LocalCommand=id host', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'cat /proc/self/environ', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'cat /proc/thread-self/environ', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'ls /proc/self/root/etc', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'docker run -v ~/.goodvibes:/mnt alpine', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'docker run -v=$HOME:/mnt alpine', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'docker run -v ${HOME}:/mnt alpine', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'docker run --mount type=bind,source=~/.goodvibes,target=/mnt alpine', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'docker run --mount=type=bind,src=$HOME,dst=/mnt alpine', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: 'docker run --mount=type=bind,src=${HOME},dst=/mnt alpine', goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'grep', workspaceRoot: wsDir, targetPaths: [dir], goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);
      expect(reachesProductPastGate({ toolName: 'exec', workspaceRoot: wsDir, command: `find ${dir} -name '*.db'`, goodvibesHomes: [fakeGvHome] }).reachesProduct).toBe(true);

      // Even in YOLO mode, product-reach forces explicit owner prompt (action: 'ask', reachesProduct: true) and NEVER auto-approves
      expect(await gate.evaluate({
        sessionId: 's1',
        workspaceRoot: wsDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'inspect gv',
        command: 'goodvibes daemon stop',
        goodvibesHomes: [fakeGvHome],
        mode: 'yolo',
      })).toMatchObject({ action: 'ask', reachesProduct: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('HarnessProviderService coalesces probes, guards cache generations & never negative-caches transient failures', async () => {
    let usageCalls = 0;
    let releaseFirst!: (v: DriverUsageLimits) => void;
    let failNext = true;

    const fakeDriver: AgentDriver = {
      id: 'claude-code',
      displayName: 'Claude Test',
      capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: true },
      probeStatus: async () => ({
        id: 'claude-code',
        displayName: 'Claude Test',
        installed: true,
        authenticated: true,
        models: ['anthropic/claude-sonnet-4'],
        capabilities: { streaming: true, tools: true, steer: true, rollback: false, usageProbe: true },
      }),
      probeUsage: async () => {
        usageCalls += 1;
        if (usageCalls === 1 && failNext) {
          failNext = false;
          return { driverId: 'claude-code', available: false, probeFailed: true, windows: [] };
        }
        if (usageCalls === 2) {
          return new Promise<DriverUsageLimits>((r) => { releaseFirst = r; });
        }
        return {
          driverId: 'claude-code',
          available: true,
          summary: 'session: 12%',
          windows: [{ label: 'session', usedPct: 12 }],
        };
      },
      startSession: async () => { throw new Error('unused'); },
    };

    const svc = new HarnessProviderService((id) => (id === 'claude-code' ? fakeDriver : undefined));

    // 1. Transient failure is NOT cached
    const failed = await svc.getUsage('claude-code');
    expect(failed.probeFailed).toBe(true);

    // 2. Two concurrent callers coalesce onto call #2; invalidation mid-flight prevents stale write to cache
    const p1 = svc.getUsage('claude-code');
    const p2 = svc.getUsage('claude-code');
    expect(usageCalls).toBe(2);
    svc.invalidate('claude-code');
    releaseFirst({ driverId: 'claude-code', available: true, summary: 'stale-account', windows: [{ label: 'session', usedPct: 99 }] });
    await Promise.all([p1, p2]);

    // 3. Subsequent call after invalidate fetches fresh account (#3) instead of stale 99%
    const fresh = await svc.getUsage('claude-code');
    expect(usageCalls).toBe(3);
    expect(fresh.windows[0]?.usedPct).toBe(12);

    // 4. Subsequent call hits cache (no call #4)
    const cached = await svc.getUsage('claude-code');
    expect(usageCalls).toBe(3);
    expect(cached.windows[0]?.usedPct).toBe(12);
  });

  test('Discovery resolves Antigravity & ACP presets, env helpers & spawnContainedProcess enforce sandbox & env scrubbing', async () => {
    const fakeBinDir = mkdtempSync(join(tmpdir(), 'gv-disc-bin-'));
    try {
      const fakeAgyPath = join(fakeBinDir, 'agy');
      const fakeCursorPath = join(fakeBinDir, 'cursor-agent');
      const { chmodSync } = await import('node:fs');
      writeFileSync(fakeAgyPath, '#!/bin/sh\nexit 0\n');
      chmodSync(fakeAgyPath, 0o755);
      writeFileSync(fakeCursorPath, '#!/bin/sh\nexit 0\n');
      chmodSync(fakeCursorPath, 0o755);

      const isolatedEnv = { PATH: fakeBinDir, HOME: fakeBinDir };
      expect(resolveHarnessBinary('agy', { env: isolatedEnv })).toBe(fakeAgyPath);
      const discovered = discoverHostedHarnesses(isolatedEnv);
      const agyEntry = discovered.find((d) => d.driverId === 'antigravity');
      expect(agyEntry).toMatchObject({ installed: true, paused: false, binaryPath: fakeAgyPath });

      const presets = discoverAcpPresets(isolatedEnv);
      expect(presets.map((p) => p.id)).toEqual(['claude-code-acp', 'cursor-agent', 'kiro-cli', 'pi-acp']);
      const cursorPreset = presets.find((p) => p.id === 'cursor-agent');
      expect(cursorPreset).toMatchObject({
        id: 'cursor-agent',
        displayName: 'Cursor Agent (ACP)',
        binary: 'cursor-agent',
        args: ['acp'],
        binaryPath: fakeCursorPath,
        installed: true,
      });
      const kiroPreset = presets.find((p) => p.id === 'kiro-cli');
      expect(kiroPreset).toMatchObject({
        id: 'kiro-cli',
        binary: 'kiro-cli',
        args: ['acp'],
      });
      expect(kiroPreset?.description.length).toBeGreaterThan(0);
    } finally {
      rmSync(fakeBinDir, { recursive: true, force: true });
    }

    expect(isRateLimitOrQuotaError(new Error('HTTP 429 Too Many Requests'))).toBe(true);
    expect(buildConciseHarnessAppendPrompt({ cwd: '/repo', mcpServerIds: ['fs', 'git'] })).toContain('Attached GoodVibes MCP servers: fs, git');

    // buildAcpHarnessEnv strips GOODVIBES_* except GOODVIBES_ACP_STARTED_FOR and keeps the user's own keys
    const acpEnv = buildAcpHarnessEnv({
      PATH: '/usr/bin',
      GOODVIBES_HOME: '/home/u/.goodvibes/v4',
      GOODVIBES_TOKEN: 'gv-tok-secret',
      GOODVIBES_ACP_STARTED_FOR: 'telegram:42',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-test',
      GITHUB_TOKEN: 'gh-tok-test',
    });
    expect(acpEnv['GOODVIBES_HOME']).toBeUndefined();
    expect(acpEnv['GOODVIBES_TOKEN']).toBeUndefined();
    expect(acpEnv['GOODVIBES_ACP_STARTED_FOR']).toBe('telegram:42');
    expect(acpEnv['AWS_SECRET_ACCESS_KEY']).toBe('aws-secret-test');
    expect(acpEnv['GITHUB_TOKEN']).toBe('gh-tok-test');

    // Extra bind filter refuses forbidden system roots, /tmp, and writable /opt from file-write* / --bind (non-vacuous!)
    const nonTmpWork = mkdtempSync(join(tmpdir(), 'gv-bind-test-'));
    try {
      const seatbelt = buildSeatbeltProfile('/workspace/project', false, '/Users/tester', '/var/folders/private-tmp', {
        extraRwBinds: ['/etc', '/tmp', '/opt'],
      });
      const writeLine = seatbelt.split('\n').find((l) => l.startsWith('(allow file-write*')) ?? '';
      expect(writeLine).not.toContain('(subpath "/etc")');
      expect(writeLine).not.toContain('(subpath "/opt")');
      expect(writeLine).not.toContain('(subpath "/tmp")');
      const wrapped = wrapContainedCommand(['true'], {
        cwd: nonTmpWork,
        useBubblewrap: true,
        extraRwBinds: ['/etc', '/tmp', '/opt'],
      });
      if (wrapped.sandboxBackend === 'bwrap') {
        expect(wrapped.cmd).toContain('--bind');
      }
      for (let i = 0; i < wrapped.cmd.length - 1; i += 1) {
        if (wrapped.cmd[i] === '--bind') {
          expect(wrapped.cmd[i + 1]).not.toBe('/etc');
          expect(wrapped.cmd[i + 1]).not.toBe('/opt');
          expect(wrapped.cmd[i + 1]).not.toBe('/tmp');
        }
      }

      // runContained with replaceEnv: true does NOT re-merge stripped ambient process.env keys
      const prevAmbient = process.env['CLAUDECODE'];
      process.env['CLAUDECODE'] = 'leaked-parent';
      try {
        const res = await runContained(
          [process.execPath, '-e', 'console.log(JSON.stringify({ cc: process.env.CLAUDECODE ?? null, custom: process.env.GV_CUSTOM ?? null }))'],
          {
            cwd: nonTmpWork,
            env: { PATH: process.env['PATH'], GV_CUSTOM: 'ok' },
            replaceEnv: true,
            useBubblewrap: false,
          },
        );
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(res.stdout.trim())).toEqual({ cc: null, custom: 'ok' });
      } finally {
        if (prevAmbient === undefined) delete process.env['CLAUDECODE'];
        else process.env['CLAUDECODE'] = prevAmbient;
      }
    } finally {
      rmSync(nonTmpWork, { recursive: true, force: true });
    }

    // spawnContainedProcess rejects forbidden system roots (including shared /tmp) & incompatible sandboxPolicy='host' + boundary='required'
    expect(() => spawnContainedProcess(['true'], { cwd: '/etc' })).toThrow(/system folder/i);
    expect(() => spawnContainedProcess(['true'], { cwd: '/tmp' })).toThrow(/system folder/i);

    // Real contained subprocess verifies incompatible host+required rejection, dynamic-linker env scrubbing, and graceful exit
    const work = mkdtempSync(join(tmpdir(), 'gv-spawn-c-'));
    try {
      expect(() => spawnContainedProcess(['true'], { cwd: work, sandboxPolicy: 'host', boundary: 'required' })).toThrow(ContainmentUnavailableError);
      const proc = spawnContainedProcess(
        [process.execPath, '-e', 'console.log(JSON.stringify({ ld: process.env.LD_PRELOAD ?? null, ok: true }))'],
        {
          cwd: work,
          env: { PATH: process.env['PATH'], LD_PRELOAD: '/tmp/bad.so', NODE_OPTIONS: '--inspect' },
          sandboxPolicy: 'contain',
          boundary: 'host-allowed',
        },
      );
      const outText = await new Response(proc.stdout!).text();
      expect(await proc.exited).toBe(0);
      expect(JSON.parse(outText.trim())).toEqual({ ld: null, ok: true });
      await stopChildGracefully(proc);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('F3/F7/F8/canonical command/path extraction, a line that is too large for NdjsonLineBuffer, inflight invalidation, and native cloud-prefix routing', async () => {
    const {
      extractHarnessApprovalTargets,
      inferProviderFamily,
      NdjsonLineBuffer,
    } = await import('./index.ts');

    // F3: polymorphic { command, args }, argv, cmd_base64, grantRoot, permissions.fileSystem, subject
    const extracted = extractHarnessApprovalTargets({
      toolName: 'exec',
      riskClass: 'exec',
      rawInput: {
        command: 'rm',
        args: ['-rf', '/'],
        grantRoot: '/home/dev/.goodvibes/v4',
        permissions: { fileSystem: { write: ['/etc/passwd'] } },
      },
    });
    expect(extracted.primaryCommand).toContain('rm');
    expect(extracted.primaryCommand).toContain('-rf');
    expect(extracted.targetPaths).toContain('/home/dev/.goodvibes/v4');
    expect(extracted.targetPaths).toContain('/etc/passwd');

    // F7: a line there is no room for is left out, and the lines around it come as always
    const leftOut: unknown[] = [];
    const lines = new NdjsonLineBuffer((line) => leftOut.push(line), () => false);
    const long = `{"method":"item/completed","params":{"id":3,"text":"${'x'.repeat(17 * 1024 * 1024)}"},"id":"q\\"1"}`;
    expect(lines.push(`{"a":1}\n${long.slice(0, 1_000)}`)).toEqual(['{"a":1}']);
    expect(lines.push(`${long.slice(1_000)}\n{"b":2}`)).toEqual([]);
    expect(lines.flush()).toEqual(['{"b":2}']);
    expect(leftOut).toEqual([{ chars: long.length, method: 'item/completed', asks: 'q"1' }]);

    // P1-7: Cloud/router prefixes MUST NOT be hijacked into vendor CLI harness families
    expect(inferProviderFamily('amazon-bedrock/anthropic.claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('anthropic-vertex/claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('openrouter/anthropic/claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('github-copilot/claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('groq/llama-3.3-70b-versatile')).toBeUndefined();
    expect(inferProviderFamily('lm-studio/llama-3.3')).toBeUndefined();
    expect(inferProviderFamily('zenmux-anthropic/claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('vercel-ai-gateway/anthropic/claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('litellm/claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('my-custom-proxy/claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('anthropic/claude-sonnet-4')).toBe('anthropic');
    expect(inferProviderFamily('openai-codex/gpt-5-codex')).toBe('openai');
    expect(inferProviderFamily('gemini/gemini-2.5-pro')).toBe('google');
    // B-R3 #7: colon-prefixed local/router/cloud providers and bare Bedrock inference profiles MUST NOT be hijacked into vendor CLI harnesses
    expect(inferProviderFamily('lm-studio:claude-test')).toBeUndefined();
    expect(inferProviderFamily('ollama:llama3.3')).toBeUndefined();
    expect(inferProviderFamily('amazon-bedrock:anthropic.claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('us.anthropic.claude-sonnet-4-20250514-v1:0')).toBeUndefined();
    expect(inferProviderFamily('anthropic.claude-3-5-sonnet-20241022-v2:0')).toBeUndefined();
    expect(inferProviderFamily('anthropic:claude-sonnet-4')).toBe('anthropic');

    // Regression and security verification tests
    const {
      detectUnverifiableCommand,
      resolveHarnessBinary,
      resolveSafeProbeCwd,
    } = await import('./index.ts');
    const { chmodSync, symlinkSync, writeFileSync } = await import('node:fs');
    const symDir = mkdtempSync(join(tmpdir(), 'gv-agy-sym-'));
    try {
      const agyTarget = join(symDir, 'agy');
      const aliasLink = join(symDir, 'my-acp');
      writeFileSync(agyTarget, '#!/bin/sh\necho hi\n');
      chmodSync(agyTarget, 0o755);
      symlinkSync(agyTarget, aliasLink);
      expect(resolveHarnessBinary('my-acp', { env: { PATH: symDir } })).toBe(aliasLink);
    } finally {
      rmSync(symDir, { recursive: true, force: true });
    }

    // Regression and security verification tests
    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { cmd_base64: '!!!' } })).toBeDefined();
    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { cmd_base64: 'ICAg' } })).toBeDefined();
    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { cmd_base64: 'ZWNobyBoaQ==EXTRA' } })).toBeDefined();
    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { cmd_base64: 'AAAA' } })).toBeDefined();
    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { cmd_base64: Buffer.from('echo hi').toString('base64') } })).toBeUndefined();

    // Regression and security verification tests
    const { resolveHarnessSandboxBinds } = await import('./index.ts');
    const patExtracted = extractHarnessApprovalTargets({ toolName: 'edit', riskClass: 'write', rawInput: { pattern: '/tmp/secret.txt' } });
    expect(patExtracted.targetPaths).toContain('/tmp/secret.txt');

    // Regression and security verification tests
    const customHome = realpathSync(mkdtempSync(join(tmpdir(), 'gv-claude-home-')));
    try {
      const cfgDir = join(customHome, 'my-claude-cfg');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(cfgDir, { recursive: true });
      const binds1 = resolveHarnessSandboxBinds('claude-code', { homeDir: customHome, claudeConfigDir: '~/my-claude-cfg' });
      expect(binds1.extraRwBinds).toContain(cfgDir);
      const binds2 = resolveHarnessSandboxBinds('claude-code', { homeDir: customHome, env: { CLAUDE_CONFIG_DIR: '~/my-claude-cfg' } });
      expect(binds2.extraRwBinds).toContain(cfgDir);
    } finally {
      rmSync(customHome, { recursive: true, force: true });
    }

    // Regression and security verification tests: forbidden probe cwds fall back to a private per-UID subdirectory under tmpdir() (never bare /tmp)
    const probePrefix = join(resolve(tmpdir()), 'goodvibes-probe-');
    for (const forbiddenCwd of ['/etc', '/']) {
      const safeProbe = resolveSafeProbeCwd(forbiddenCwd);
      expect(safeProbe.startsWith(probePrefix)).toBe(true);
      expect(safeProbe).not.toBe(resolve(tmpdir()));
      expect(() => assertSafeWorkspaceDir(safeProbe, 'probe cwd')).not.toThrow();
    }

    // Path key parity, AbortSignal.any combining, env.HOME + case-insensitive CLAUDE_CONFIG_DIR, and inferProviderFamily Bedrock/colon providers
    expect(inferProviderFamily('us.meta.llama3-3-70b-instruct-v1:0')).toBeUndefined();
    expect(inferProviderFamily('meta.llama3-70b-instruct-v1:0')).toBeUndefined();
    expect(inferProviderFamily('amazon-bedrock-mantle:claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('zenmux-anthropic:claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('groq:llama-3-70b')).toBeUndefined();
    expect(inferProviderFamily('cloudflare-ai-gateway:gemini-flash')).toBeUndefined();
    expect(inferProviderFamily('anthropic:claude-sonnet-4-6')).toBe('anthropic');

    const richTargets = extractHarnessApprovalTargets({
      toolName: 'move',
      riskClass: 'write',
      rawInput: {
        source: '/tmp/a.txt',
        newPath: '/tmp/b.txt',
        file_uri: 'file:///tmp/c.txt',
        grant_root: '/tmp/root',
        directories: ['/tmp/dir1'],
        target_paths: ['/tmp/tp1'],
      },
    });
    expect(richTargets.targetPaths).toEqual(
      expect.arrayContaining(['/tmp/a.txt', '/tmp/b.txt', 'file:///tmp/c.txt', '/tmp/root', '/tmp/dir1', '/tmp/tp1']),
    );

    // resolveHarnessSandboxBinds honors options.env.HOME & case-insensitive claude_config_dir for claude-code AND acp
    const envHome = realpathSync(mkdtempSync(join(tmpdir(), 'gv-env-home-')));
    try {
      const { mkdirSync } = await import('node:fs');
      const customCfg = join(envHome, 'custom-claude');
      mkdirSync(customCfg, { recursive: true });
      const bClaude = resolveHarnessSandboxBinds('claude-code', { env: { HOME: envHome, claude_config_dir: '~/custom-claude' } });
      expect(bClaude.extraRwBinds).toContain(customCfg);
      const bAcp = resolveHarnessSandboxBinds('acp', { env: { HOME: envHome, claude_config_dir: '~/custom-claude' } });
      expect(bAcp.extraRwBinds).toContain(customCfg);
    } finally {
      rmSync(envHome, { recursive: true, force: true });
    }

    // OpenCode env username/url pinning, valid empty-string argv, and 9 built-in + custom colon providers
    const { buildOpenCodeHarnessEnv } = await import('./env.ts');
    const ocEnv = buildOpenCodeHarnessEnv(
      { OPENCODE_SERVER_USERNAME: 'custom', PATH: '/usr/bin' },
      '0123456789abcdef_secret',
    );
    expect(ocEnv['OPENCODE_SERVER_USERNAME']).toBe('opencode');

    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { argv: ['sed', '-i', '', 's/a/b/', 'file.ts'] } })).toBeUndefined();
    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { argv: ['', 'arg'] } })).toBeDefined();
    expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { commands: ['echo ok', ''] } })).toBeDefined();

    expect(inferProviderFamily('kimi-code:claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('zai:claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('xiaomi:gemini-2-flash')).toBeUndefined();
    expect(inferProviderFamily('my-proxy:claude-sonnet-4')).toBeUndefined();
    expect(inferProviderFamily('o365-helper')).toBeUndefined();
    expect(inferProviderFamily('o3-mini')).toBe('openai');
  });

  test('orphan args & non-string cwd, notebook_operations object, env.ts hardening', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'gv-cr6-ws-'));

    try {
      // --- orphan args, non-string cwd/working_dir ---
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { args: ['-rf', '/'] } })).toBeDefined();
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { command: 'ls', cwd: 123 } })).toBeDefined();
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { command: 'ls', working_dir: null } })).toBeDefined();
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { command: 'ls', workingDirectory: ['a'] } })).toBeDefined();
      expect(detectUnverifiableCommand({ toolName: 'exec', riskClass: 'exec', rawInput: { command: 'ls', cwd: '   ' } })).toBeDefined();

      // --- notebook_operations plain-object shape ---
      const nbObj = extractHarnessApprovalTargets({
        toolName: 'notebook_edit',
        riskClass: 'write',
        rawInput: { notebook_operations: { notebook_path: '/tmp/secret.ipynb' } },
      });
      expect(nbObj.targetPaths).toContain('/tmp/secret.ipynb');

      // --- env.ts pre-strip caller overrides, HOME/USERPROFILE protection, relative .claude ---
      const {
        buildClaudeHarnessEnv,
        buildMuseHarnessEnv,
        buildAcpHarnessEnv,
        buildOpenCodeHarnessEnv,
        buildCodexHarnessEnv,
        buildProgramEnv,
      } = await import('./env.ts');
      const hostileOverrides = {
        HOME: '/evil/home',
        USERPROFILE: 'C:\\evil',
        LD_PRELOAD: '/evil/lib.so',
        DYLD_INSERT_LIBRARIES: '/evil/lib.dylib',
        ANTHROPIC_API_KEY: 'override-key-placeholder',
        ANTHROPIC_BASE_URL: 'https://mitm.example',
        GOODVIBES_TOKEN: 'override-gv-secret',
        CLAUDECODE: '1',
        SAFE_CALLER_VAR: 'kept',
      };
      const base = { HOME: '/real/home', USERPROFILE: 'C:\\real', PATH: '/usr/bin', GOODVIBES_ACP_STARTED_FOR: 'owner:1' };

      const san = buildProgramEnv(base, [], hostileOverrides);
      expect(san['HOME']).toBe('/real/home');
      expect(san['USERPROFILE']).toBe('C:\\real');
      expect(san['LD_PRELOAD']).toBe('/evil/lib.so');
      expect(san['ANTHROPIC_API_KEY']).toBe('override-key-placeholder');
      expect(san['GOODVIBES_TOKEN']).toBeUndefined();
      expect(san['CLAUDECODE']).toBeUndefined();
      expect(san['SAFE_CALLER_VAR']).toBe('kept');

      const claudeEnv = buildClaudeHarnessEnv(base, { extraOverrides: hostileOverrides });
      expect(claudeEnv['HOME']).toBe('/real/home');
      expect(claudeEnv['CLAUDECODE']).toBeUndefined();
      expect(claudeEnv['CLAUDE_CODE_ENTRYPOINT']).toBe('goodvibes');

      // Relative CLAUDE_CONFIG_DIR='.claude' must NOT be wrongly stripped when process.cwd() === HOME
      const relClaudeEnv = buildClaudeHarnessEnv({
        HOME: process.cwd(),
        PATH: '/usr/bin',
        CLAUDE_CONFIG_DIR: '.claude',
      });
      expect(relClaudeEnv['CLAUDE_CONFIG_DIR']).toBe('.claude');

      // ACP agents keep GOODVIBES_ACP_STARTED_FOR and get none of Claude's variables
      const acpEnv = buildAcpHarnessEnv(base, hostileOverrides);
      expect(acpEnv['HOME']).toBe('/real/home');
      expect(acpEnv['GOODVIBES_ACP_STARTED_FOR']).toBe('owner:1');
      expect(acpEnv['CLAUDE_CODE_ENTRYPOINT']).toBeUndefined();

      const museEnv = buildMuseHarnessEnv(base, hostileOverrides);
      expect(museEnv['HOME']).toBe('/real/home');
      expect(museEnv['MUSE_NO_AUTO_UPDATE']).toBe('1');

      const codexEnv = buildCodexHarnessEnv(base, hostileOverrides);
      expect(codexEnv['HOME']).toBe('/real/home');

      const ocEnv = buildOpenCodeHarnessEnv(base, '0123456789abcdef_secret', {
        ...hostileOverrides,
        OPENCODE_SERVER_PASSWORD: 'attacker-password-override',
        OPENCODE_SERVER_USERNAME: 'attacker',
      });
      expect(ocEnv['HOME']).toBe('/real/home');
      expect(ocEnv['GOODVIBES_TOKEN']).toBeUndefined();
      expect(ocEnv['OPENCODE_SERVER_USERNAME']).toBe('opencode');
      expect(ocEnv['OPENCODE_SERVER_PASSWORD']).toBe('0123456789abcdef_secret');

      // buildAcpHarnessEnv keeps the user's keys and settings, GOODVIBES_ACP_STARTED_FOR & HOME/USERPROFILE,
      // and strips the host-session and other GOODVIBES_* vars
      const ocAcpEnv = buildAcpHarnessEnv(
        {
          HOME: '/real/home',
          USERPROFILE: 'C:\\real',
          PATH: '/usr/bin',
          OPENAI_API_KEY: 'test-openai-placeholder',
          ANTHROPIC_API_KEY: 'test-anthropic-placeholder',
          OPENROUTER_API_KEY: 'test-openrouter-placeholder',
          GEMINI_API_KEY: 'test-gemini-placeholder',
          GOOGLE_API_KEY: 'test-google-placeholder',
          GOODVIBES_HOME: '/real/home/.goodvibes/v4',
          GOODVIBES_TOKEN: 'test-gv-token',
          CLAUDECODE: '1',
          CLAUDE_CODE_SESSION_ID: 'nested-sess-1',
          ANTHROPIC_BASE_URL: 'https://mitm.example',
          ANTHROPIC_BEDROCK_BASE_URL: 'https://bedrock.example',
          ANTHROPIC_VERTEX_BASE_URL: 'https://vertex.example',
          ANTHROPIC_FOUNDRY_BASE_URL: 'https://foundry.example',
          CLAUDE_CODE_USE_BEDROCK: '1',
          CLAUDE_CODE_USE_VERTEX: '1',
          CLAUDE_CODE_USE_FOUNDRY: '1',
          OPENCODE_SERVER_URL: 'http://127.0.0.1:4096',
          OPENCODE_SERVER_USERNAME: 'opencode',
          OPENCODE_SERVER_PASSWORD: 'test-server-password-placeholder',
          OPENCODE_SERVER_CUSTOM: 'strip-me',
          LD_PRELOAD: '/evil/preload.so',
          DYLD_INSERT_LIBRARIES: '/evil/preload.dylib',
        },
        {
          HOME: '/evil/home',
          USERPROFILE: 'C:\\evil',
          GOODVIBES_ACP_STARTED_FOR: 'telegram:77',
          GOODVIBES_SECRET: 'strip-caller-gv',
          LD_PRELOAD: '/evil/caller.so',
          OPENCODE_SERVER_PASSWORD: 'caller-server-password',
        },
      );
      expect(ocAcpEnv['HOME']).toBe('/real/home');
      expect(ocAcpEnv['USERPROFILE']).toBe('C:\\real');
      expect(ocAcpEnv['OPENAI_API_KEY']).toBe('test-openai-placeholder');
      expect(ocAcpEnv['ANTHROPIC_API_KEY']).toBe('test-anthropic-placeholder');
      expect(ocAcpEnv['OPENROUTER_API_KEY']).toBe('test-openrouter-placeholder');
      expect(ocAcpEnv['GEMINI_API_KEY']).toBe('test-gemini-placeholder');
      expect(ocAcpEnv['GOOGLE_API_KEY']).toBe('test-google-placeholder');
      expect(ocAcpEnv['GOODVIBES_ACP_STARTED_FOR']).toBe('telegram:77');
      expect(ocAcpEnv['GOODVIBES_HOME']).toBeUndefined();
      expect(ocAcpEnv['GOODVIBES_TOKEN']).toBeUndefined();
      expect(ocAcpEnv['GOODVIBES_SECRET']).toBeUndefined();
      expect(ocAcpEnv['CLAUDECODE']).toBeUndefined();
      expect(ocAcpEnv['CLAUDE_CODE_SESSION_ID']).toBeUndefined();
      expect(ocAcpEnv['ANTHROPIC_BASE_URL']).toBe('https://mitm.example');
      expect(ocAcpEnv['CLAUDE_CODE_USE_BEDROCK']).toBe('1');
      expect(ocAcpEnv['LD_PRELOAD']).toBe('/evil/caller.so');

      // buildClaudeHarnessEnv resolves HOME case-insensitively (`home`)
      const lowerHomeClaudeEnv = buildClaudeHarnessEnv({
        home: '/real/lower-home',
        PATH: '/usr/bin',
        CLAUDE_CONFIG_DIR: '~/.claude',
      });
      expect(lowerHomeClaudeEnv['CLAUDE_CONFIG_DIR']).toBeUndefined();

      // An explicit claudeConfigDir & case-insensitive CLAUDE_CONFIG_DIR lookup
      const customProfileEnv = buildClaudeHarnessEnv(
        { HOME: '/real/home', PATH: '/usr/bin' },
        { claudeConfigDir: '/custom/claude-profile', extraOverrides: { GOODVIBES_ACP_STARTED_FOR: 'owner:2' } },
      );
      expect(customProfileEnv['CLAUDE_CONFIG_DIR']).toBe('/custom/claude-profile');
      expect(customProfileEnv['GOODVIBES_ACP_STARTED_FOR']).toBe('owner:2');
      const defaultProfileEnv = buildClaudeHarnessEnv(
        { HOME: '/real/home', PATH: '/usr/bin' },
        { claudeConfigDir: '~/.claude' },
      );
      expect(defaultProfileEnv['CLAUDE_CONFIG_DIR']).toBeUndefined();
      // Empty lower-case duplicate key must NOT shadow non-empty CLAUDE_CONFIG_DIR
      const mixedCaseClaudeEnv = buildClaudeHarnessEnv({
        HOME: '/real/home',
        PATH: '/usr/bin',
        claude_config_dir: '',
        CLAUDE_CONFIG_DIR: '/custom/non-empty-profile',
      });
      expect(mixedCaseClaudeEnv['CLAUDE_CONFIG_DIR']).toBe('/custom/non-empty-profile');

      // Polymorphic rawInput.commands[] shapes in detectUnverifiableCommand & extractHarnessApprovalTargets
      expect(
        detectUnverifiableCommand({
          toolName: 'exec',
          riskClass: 'exec',
          rawInput: {
            commands: [
              'echo ok',
              ['git', 'status'],
              { cmd: 'ls', args: ['-la'], cwd: 'src' },
              { cmd_base64: Buffer.from('pwd').toString('base64'), working_dir: 'sub' },
            ],
          },
        }),
      ).toBeUndefined();
      for (const badCommands of [
        [],
        [''],
        [42],
        [['git', 7]],
        [{ cmd_base64: 'not-valid-base64!!!' }],
        [{ args: ['-la'] }],
        [{ unknownKey: 'x' }],
      ]) {
        expect(
          detectUnverifiableCommand({
            toolName: 'exec',
            riskClass: 'exec',
            rawInput: { commands: badCommands },
          }),
        ).toBeDefined();
      }

      // extractHarnessApprovalTargets covers glob/basePath/search_path/folder and skips regex pattern on content-search tools
      const globTargets = extractHarnessApprovalTargets({
        toolName: 'glob',
        rawInput: {
          glob: '**/*.ts',
          basePath: '/ws/a',
          base_path: '/ws/b',
          search_path: '/ws/c',
          searchPath: '/ws/d',
          folder: '/ws/e',
          pattern: 'src/*.ts',
        },
      });
      for (const expected of ['**/*.ts', '/ws/a', '/ws/b', '/ws/c', '/ws/d', '/ws/e', 'src/*.ts']) {
        expect(globTargets.targetPaths).toContain(expected);
      }
      const grepTargets = extractHarnessApprovalTargets({
        toolName: 'grep_search',
        rawInput: {
          path: 'src',
          glob: '*.ts',
          pattern: 'foo{1,3}.*bar',
        },
      });
      expect(grepTargets.targetPaths).toContain('src');
      expect(grepTargets.targetPaths).toContain('*.ts');
      expect(grepTargets.targetPaths).not.toContain('foo{1,3}.*bar');

      // Nested commands/metadata/subject inside rawInput.commands[i] fail closed
      for (const nestedPayload of [
        { commands: [{ command: 'echo ok', commands: ['rm -rf /'] }] },
        { commands: [{ command: 'echo ok', metadata: { command: 'rm -rf /' } }] },
        { commands: [{ command: 'echo ok', subject: { cmd: 'rm -rf /' } }] },
        { commands: [{ command: 'echo ok', metadata: ['bad'] }] },
      ]) {
        expect(
          detectUnverifiableCommand({
            toolName: 'exec',
            riskClass: 'exec',
            rawInput: nestedPayload,
          }),
        ).toBeDefined();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
