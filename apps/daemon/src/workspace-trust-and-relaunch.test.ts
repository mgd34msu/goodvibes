import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnOptions } from 'node:child_process';
import { relaunchDaemonDetached, resolveDaemonRelaunchArgs, stripInheritedSupervisorEnv } from './relaunch.ts';
import { startDaemon } from './server.ts';
import { isDaemonSupervised } from './supervisor-detection.ts';

describe('daemon protocolVersion /health, workspace trust RPCs, and unsupervised self-relaunch', () => {
  test('isDaemonSupervised detects exact supervisor ownership without false positives from inherited terminal env', () => {
    expect(isDaemonSupervised({}, 'linux', 1234)).toBe(false);
    expect(isDaemonSupervised({ GOODVIBES_SUPERVISED: '1' }, 'linux', 1234)).toBe(true);
    // Inherited terminal/desktop-session systemd env vars must NEVER fool the daemon into exiting 75
    expect(isDaemonSupervised({ INVOCATION_ID: 'abc123' }, 'linux', 1234)).toBe(false);
    expect(isDaemonSupervised({ NOTIFY_SOCKET: '/run/systemd/notify' }, 'linux', 1234)).toBe(false);
    expect(isDaemonSupervised({ SYSTEMD_EXEC_PID: '9999' }, 'linux', 1234)).toBe(false);
    // Exact PID match proves systemd launched THIS daemon process directly
    expect(isDaemonSupervised({ SYSTEMD_EXEC_PID: '1234' }, 'linux', 1234)).toBe(true);
    // macOS launchd matches only our exact service label, not inherited GUI terminal XPC_SERVICE_NAME
    expect(isDaemonSupervised({ XPC_SERVICE_NAME: 'dev.goodvibes.daemon' }, 'darwin', 1234)).toBe(true);
    expect(isDaemonSupervised({ XPC_SERVICE_NAME: 'application.com.apple.Terminal.12345' }, 'darwin', 1234)).toBe(false);
    expect(isDaemonSupervised({ XPC_SERVICE_NAME: '0' }, 'darwin', 1234)).toBe(false);
    expect(isDaemonSupervised({ XPC_SERVICE_NAME: 'dev.goodvibes.daemon' }, 'linux', 1234)).toBe(false);

    const stripped = stripInheritedSupervisorEnv({
      PATH: '/usr/bin',
      GOODVIBES_SUPERVISED: '1',
      INVOCATION_ID: 'abc',
      NOTIFY_SOCKET: '/run/notify',
      SYSTEMD_EXEC_PID: '1234',
      XPC_SERVICE_NAME: 'dev.goodvibes.daemon',
    });
    expect(stripped).toEqual({ PATH: '/usr/bin' });
  });

  test('resolveDaemonRelaunchArgs strips virtual BunFS entrypoints while preserving script/CLI args', () => {
    expect(resolveDaemonRelaunchArgs(['/usr/local/bin/goodvibes-daemon', '/$bunfs/root/goodvibes-daemon', '--port', '4878']))
      .toEqual(['--port', '4878']);
    expect(resolveDaemonRelaunchArgs(['/usr/bin/bun', 'apps/daemon/src/index.ts', '--verbose']))
      .toEqual(['apps/daemon/src/index.ts', '--verbose']);
  });

  test('relaunchDaemonDetached spawns detached without an input and calls unref()', () => {
    let capturedCmd = '';
    let capturedArgs: readonly string[] = [];
    let capturedOpts: SpawnOptions | undefined;
    let unrefCalled = false;

    const res = relaunchDaemonDetached({
      executable: '/usr/local/bin/goodvibes-daemon',
      args: ['--port', '4878'],
      env: { GOODVIBES_PORT: '4878' },
      spawnImpl: (cmd, args, opts) => {
        capturedCmd = cmd;
        capturedArgs = args;
        capturedOpts = opts;
        return {
          pid: 42424,
          unref: () => { unrefCalled = true; },
        };
      },
    });

    expect(res).toEqual({ ok: true, pid: 42424 });
    expect(capturedCmd).toBe('/usr/local/bin/goodvibes-daemon');
    expect(capturedArgs).toEqual(['--port', '4878']);
    expect(capturedOpts?.detached).toBe(true);
    expect(capturedOpts?.stdio).toContain('ignore');
    expect(unrefCalled).toBe(true);
  });

  test('/health advertises protocolVersion 1 and workspace.trust.* gates repo-local skills while keeping user skills active', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-daemon-trust-'));
    const dataDir = join(dir, 'home');
    const repoDir = join(dir, 'fresh-repo');
    mkdirSync(join(dataDir, 'skills', 'user-ok'), { recursive: true });
    writeFileSync(
      join(dataDir, 'skills', 'user-ok', 'SKILL.md'),
      '---\nname: user-ok\ndescription: User skill\n---\nAlways active.\n',
      'utf8',
    );
    mkdirSync(join(repoDir, '.goodvibes', 'skills', 'repo-local'), { recursive: true });
    writeFileSync(
      join(repoDir, '.goodvibes', 'skills', 'repo-local', 'SKILL.md'),
      '---\nname: repo-local\ndescription: Repo local skill\n---\nRequires workspace trust.\n',
      'utf8',
    );

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.sqlite'),
      writeDiscoveryFile: false,
    });

    const rpc = async <T>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      const resp = await fetch(`${daemon.url}/api/rpc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${daemon.token}`,
        },
        body: JSON.stringify({ method, params }),
      });
      const body = (await resp.json()) as { ok: boolean; result?: T; error?: { message?: string } };
      if (!resp.ok || !body.ok) {
        throw new Error(body.error?.message ?? `RPC ${method} failed (${resp.status})`);
      }
      return body.result as T;
    };

    try {
      // 1. /health includes protocolVersion: 1 and minClientProtocolVersion: 1
      const healthRes = await fetch(`${daemon.url}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as Record<string, unknown>;
      expect(health['ok']).toBe(true);
      expect(health['protocolVersion']).toBe(1);
      expect(health['minClientProtocolVersion']).toBe(1);

      // 2. Enable mod-skills and register a fresh (unseen) project
      await rpc('modules.setEnabled', { moduleId: 'mod-skills', enabled: true });
      const statusBefore = await rpc<{ path: string; status: string; trusted: boolean }>(
        'workspace.trust.status',
        { path: repoDir },
      );
      expect(statusBefore.status).toBe('unknown');
      expect(statusBefore.trusted).toBe(false);

      await rpc('project.upsert', { name: 'Fresh Repo', path: repoDir });

      // Repo-local skill starts as draft (inactive); user skill is approved (active)
      const skillsBefore = await rpc<{ skills: Array<{ id: string; reviewState: string; sourceTier?: string }> }>(
        'skills.list',
        {},
      );
      expect(skillsBefore.skills.find((s) => s.id === 'user-ok')?.reviewState).toBe('approved');
      expect(skillsBefore.skills.find((s) => s.id === 'repo-local')?.reviewState).toBe('draft');

      // 3. Trusting the workspace promotes repo-local skills immediately and persists in workspace.trust.list
      const trustSet = await rpc<{ path: string; trusted: boolean; status: string; promotedSkills: number }>(
        'workspace.trust.set',
        { path: repoDir, trusted: true },
      );
      expect(trustSet.trusted).toBe(true);
      expect(trustSet.status).toBe('trusted');
      expect(trustSet.promotedSkills).toBe(1);

      const skillsAfterTrust = await rpc<{ skills: Array<{ id: string; reviewState: string }> }>('skills.list', {});
      expect(skillsAfterTrust.skills.find((s) => s.id === 'repo-local')?.reviewState).toBe('approved');

      const trustList = await rpc<{ workspaces: Array<{ path: string; trusted: boolean }> }>('workspace.trust.list', {});
      expect(trustList.workspaces.some((w) => w.path === realpathSync(repoDir) && w.trusted)).toBe(true);

      // 4. Untrusting marks workspace untrusted and demotes repo-local skills back to draft
      const untrustSet = await rpc<{ trusted: boolean; status: string; demotedSkills: number }>(
        'workspace.trust.set',
        { path: repoDir, trusted: false },
      );
      expect(untrustSet.trusted).toBe(false);
      expect(untrustSet.status).toBe('untrusted');
      expect(untrustSet.demotedSkills).toBe(1);

      const skillsAfterUntrust = await rpc<{ skills: Array<{ id: string; reviewState: string }> }>('skills.list', {});
      expect(skillsAfterUntrust.skills.find((s) => s.id === 'repo-local')?.reviewState).toBe('draft');
      expect(skillsAfterUntrust.skills.find((s) => s.id === 'user-ok')?.reviewState).toBe('approved');
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
