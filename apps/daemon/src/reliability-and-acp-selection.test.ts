import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverId, SessionRecord } from '@goodvibes/contracts';
import type { AgentDriver, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import { runContained } from '@goodvibes/sandbox';
import { createWorktree, pruneOrphanManagedWorktrees } from '@goodvibes/vcs-git';
import { BootRollbackCoordinator } from './boot-rollback.ts';
import { DAEMON_VERSION } from './daemon-boot.ts';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ readonly ok: boolean; readonly result?: T; readonly error?: string }> {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ method, params: params ?? {} }),
  });
  return (await res.json()) as { readonly ok: boolean; readonly result?: T; readonly error?: string };
}

async function initGitRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
  writeFileSync(join(dir, 'README.md'), 'initial\n', 'utf8');
  await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });
}

function makeStubDriver(
  id: DriverId,
  opts?: {
    readonly onStart?: (sessionOpts: DriverSessionOptions) => void;
    readonly reply?: (prompt: string) => string;
  },
): AgentDriver {
  return {
    id,
    displayName: `Stub ${id}`,
    capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
    async probeStatus() {
      return {
        id,
        displayName: `Stub ${id}`,
        installed: true,
        authenticated: true,
        models: [],
        capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      };
    },
    async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
      opts?.onStart?.(sessionOpts);
      return {
        driverId: id,
        sessionId: sessionOpts.sessionId,
        async sendTurn(prompt, callbacks) {
          const text = opts?.reply ? opts.reply(prompt) : `ok:${prompt}`;
          callbacks.onDelta(text);
          return { content: text, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

describe('Workstream 1: Data-Loss, Reliability & ACP Agent Selection', () => {
  test('ACP agent selection via acpAgentId override and acp:<id> model passes acpAgentId to driver.startSession', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ws1-acp-'));
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });

    const seenStartOpts: DriverSessionOptions[] = [];
    const stubAcp = makeStubDriver('acp', {
      onStart: (o) => seenStartOpts.push(o),
    });
    const stubNative = makeStubDriver('native');

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [stubNative, stubAcp],
    });
    try {
      const proj = (await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'ws',
        path: ws,
      })).result!;

      // 1. Select via explicit acpAgentId on session.create
      const sess1 = (await callRpc<SessionRecord>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'ACP explicit',
        driverId: 'acp',
        acpAgentId: 'gemini-cli',
      })).result!;

      const done1 = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sess1.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess1.id, content: 'hello acp 1' });
      await done1;
      expect(seenStartOpts.at(-1)?.acpAgentId).toBe('gemini-cli');

      // 2. Switch ACP agent via session.update using model "acp:goose" -> evicts cached driver and starts with acpAgentId="goose"
      const upd = await callRpc(daemon.url, daemon.token, 'session.update', {
        sessionId: sess1.id,
        acpAgentId: null,
        model: 'acp:goose',
      });
      expect(upd.ok).toBe(true);

      const done2 = new Promise<void>((resolve) => {
        const unsub = daemon.sink.subscribe((env) => {
          if (env.sessionId === sess1.id && env.event.type === 'turn.completed') {
            unsub();
            resolve();
          }
        });
      });
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess1.id, content: 'hello acp 2' });
      await done2;
      expect(seenStartOpts.at(-1)?.acpAgentId).toBe('goose');
      expect(seenStartOpts.at(-1)?.model).toBeUndefined();
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('git.checkpoint.restore succeeds without a live driver process AND restores attached writable repository checkpoints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ws1-cp-'));
    const primaryRepo = join(dir, 'repo-main');
    const attachedRepo = join(dir, 'repo-attached');
    const roRepo = join(dir, 'repo-ro');
    await initGitRepo(primaryRepo);
    await initGitRepo(attachedRepo);
    await initGitRepo(roRepo);

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [makeStubDriver('native')],
    });
    try {
      const projMain = (await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'main',
        path: primaryRepo,
      })).result!;
      const projAttached = (await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'attached',
        path: attachedRepo,
      })).result!;
      const projRo = (await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'ro',
        path: roRepo,
      })).result!;

      const sess = (await callRpc<SessionRecord>(daemon.url, daemon.token, 'session.create', {
        projectId: projMain.id,
        title: 'Multi-repo checkpoint restore',
        driverId: 'native',
      })).result!;

      // Attach writable secondary repo and a read-only repo
      const attachOk = await callRpc(daemon.url, daemon.token, 'session.workspace.attach', {
        sessionId: sess.id,
        projectId: projAttached.id,
        path: attachedRepo,
        readOnly: false,
      });
      expect(attachOk.ok).toBe(true);
      const attachRo = await callRpc(daemon.url, daemon.token, 'session.workspace.attach', {
        sessionId: sess.id,
        projectId: projRo.id,
        path: roRepo,
        readOnly: true,
      });
      expect(attachRo.ok).toBe(true);

      // Modify both repos, create checkpoints (NO live driver has ever started for this session!)
      writeFileSync(join(primaryRepo, 'README.md'), 'main-v1\n', 'utf8');
      writeFileSync(join(attachedRepo, 'README.md'), 'attached-v1\n', 'utf8');
      const cpMain = (await callRpc<{ id: string; sessionId: string; refName: string; commitSha: string; label: string; createdAt: number }>(
        daemon.url,
        daemon.token,
        'git.checkpoint.create',
        { cwd: primaryRepo, sessionId: sess.id, turnNumber: 1, label: 'main cp' },
      )).result!;
      const cpAttachedRaw = (await callRpc<{ id: string; sessionId: string; refName: string; commitSha: string; label: string; createdAt: number }>(
        daemon.url,
        daemon.token,
        'git.checkpoint.create',
        { cwd: attachedRepo, sessionId: sess.id, turnNumber: 2, label: 'attached cp' },
      )).result!;

      // Mutate files further
      writeFileSync(join(primaryRepo, 'README.md'), 'main-v2\n', 'utf8');
      writeFileSync(join(attachedRepo, 'README.md'), 'attached-v2\n', 'utf8');

      // 1. Restore primary checkpoint with NO live driver process attached -> MUST SUCCEED cleanly!
      const resMain = await callRpc<{ checkpointId: string }>(daemon.url, daemon.token, 'git.checkpoint.restore', {
        cwd: primaryRepo,
        checkpoint: cpMain,
      });
      expect(resMain.ok).toBe(true);
      expect(readFileSync(join(primaryRepo, 'README.md'), 'utf8')).toBe('main-v1\n');

      // 2. Restore attached writable repo checkpoint individually -> MUST SUCCEED cleanly!
      const resAttached = await callRpc<{ checkpointId: string }>(daemon.url, daemon.token, 'git.checkpoint.restore', {
        cwd: attachedRepo,
        checkpoint: cpAttachedRaw,
      });
      expect(resAttached.ok).toBe(true);
      expect(readFileSync(join(attachedRepo, 'README.md'), 'utf8')).toBe('attached-v1\n');

      // 3. Read-only attached repo MUST still be rejected
      const resRo = await callRpc(daemon.url, daemon.token, 'git.checkpoint.restore', {
        cwd: roRepo,
        checkpoint: cpAttachedRaw,
      });
      expect(resRo.ok).toBe(false);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('session.handoff without its files closes the session and leaves its dirty managed worktree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ws1-handoff-'));
    const repo = join(dir, 'repo');
    const wtPath = join(dir, 'wt-subagent-1');
    await initGitRepo(repo);
    await createWorktree({
      repoRoot: repo,
      branchName: 'gv/subagent-handoff-preserve',
      worktreePath: wtPath,
      ownership: 'subagent',
    });
    // Leave uncommitted work in the managed worktree
    writeFileSync(join(wtPath, 'uncommitted.ts'), 'export const wip = true;\n', 'utf8');

    // Stands for an older GoodVibes, which takes a chat in one request.
    const peerServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req) => (new URL(req.url).pathname === '/api/handoff/upload'
        ? Response.json({ ok: true, sessionId: 'remote_1', importedMessages: 0 })
        : Response.json({ ok: false, code: 'METHOD_NOT_FOUND', message: 'Unknown RPC method' }, { status: 404 })),
    });
    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [makeStubDriver('native')],
    });
    try {
      const proj = (await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'repo',
        path: repo,
      })).result!;
      const sess = (await callRpc<SessionRecord>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'Dirty worktree handoff',
        driverId: 'native',
        worktreePath: wtPath,
        branchName: 'gv/subagent-handoff-preserve',
      })).result!;

      const ho = await callRpc<{ ok: boolean; worktreePreserved?: boolean }>(
        daemon.url,
        daemon.token,
        'session.handoff',
        {
          sessionId: sess.id,
          targetUrl: `http://127.0.0.1:${peerServer.port}`,
          targetBearerToken: 'token-of-the-other-computer',
          // The files stay, so the worktree is the only place that has them.
          includeDiff: false,
        },
      );
      expect(ho.ok).toBe(true);
      expect(ho.result?.worktreePreserved).toBe(true);
      expect(daemon.sink.getSession(sess.id)?.status).toBe('closed');
      // What clears away the worktrees of closed chats leaves this one
      const { skippedDirtyPaths } = await pruneOrphanManagedWorktrees(repo, new Set(), { minAgeMs: 0, deleteBranches: true });
      expect(skippedDirtyPaths).toEqual([realpathSync(wtPath)]);
      expect(existsSync(join(wtPath, 'uncommitted.ts'))).toBe(true);
    } finally {
      peerServer.stop(true);
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('EADDRINUSE port conflict does NOT record a failed boot attempt toward crash rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ws1-eaddrinuse-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dataDir, 'goodvibes.db');
    mkdirSync(dataDir, { recursive: true });

    // Occupy an ephemeral port so daemon startup fails with EADDRINUSE
    const blocker = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch() {
        return new Response('occupied');
      },
    });
    try {
      const coord = new BootRollbackCoordinator({ dataDir, currentVersion: DAEMON_VERSION, dbPath });
      coord.recordPreviousVersion('4.0.0', DAEMON_VERSION);
      expect(coord.readMarker().failedStartTimestamps).toEqual([]);

      await expect(
        startDaemon({
          host: '127.0.0.1',
          port: blocker.port,
          dataDir,
          dbPath,
          writeDiscoveryFile: false,
          managedPolicy: null,
          customDrivers: [makeStubDriver('native')],
        }),
      ).rejects.toThrow();

      // Port conflict MUST NOT have recorded any failed start timestamp
      expect(coord.readMarker().failedStartTimestamps).toEqual([]);
    } finally {
      blocker.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('delegate and delegate_wait tools report subagent worktreePath and branchName to parent agent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-ws1-delegate-wt-'));
    const repo = join(dir, 'repo');
    await initGitRepo(repo);

    let firstChildRelease!: () => void;
    const firstChildGate = new Promise<void>((resolve) => { firstChildRelease = resolve; });
    let childTurnCount = 0;

    const stubNative = makeStubDriver('native', {
      reply: (prompt) => `finished:${prompt}`,
    });
    // Override startSession so the first subagent stays running while the second subagent spawns (triggering automatic worktree!)
    const controlledNative: AgentDriver = {
      ...stubNative,
      async startSession(opts) {
        const inner = await stubNative.startSession(opts);
        return {
          ...inner,
          async sendTurn(prompt, callbacks, signal) {
            if (prompt === 'hold-open-subagent') {
              await firstChildGate;
              callbacks.onDelta('child-1 done');
              return { content: 'child-1 done', cancelled: false };
            }
            childTurnCount += 1;
            return inner.sendTurn(prompt, callbacks, signal);
          },
        };
      },
    };

    const daemon = await startDaemon({
      port: 0,
      dataDir: join(dir, 'data'),
      dbPath: ':memory:',
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [controlledNative],
    });
    try {
      const proj = (await callRpc<{ id: string }>(daemon.url, daemon.token, 'project.upsert', {
        name: 'repo',
        path: repo,
      })).result!;
      const parent = (await callRpc<SessionRecord>(daemon.url, daemon.token, 'session.create', {
        projectId: proj.id,
        title: 'Parent',
        driverId: 'native',
      })).result!;

      const delegateTool = daemon.tools.get('delegate')!;
      const waitTool = daemon.tools.get('delegate_wait')!;
      const toolCtx = {
        sessionId: parent.id,
        workspaceRoot: repo,
        signal: new AbortController().signal,
      };

      // Spawn first concurrent subagent (holds active slot open)
      const res1 = await delegateTool.execute({ title: 'Worker 1', prompt: 'hold-open-subagent' }, toolCtx);
      expect(res1.ok).toBe(true);

      // Spawn second parallel subagent -> automatically provisioned in an isolated worktree!
      const res2 = await delegateTool.execute({ title: 'Worker 2', prompt: 'do parallel work' }, toolCtx);
      expect(res2.ok).toBe(true);
      expect(res2.output).toContain('worktree=');
      expect(res2.output).toContain('branch=gv/subagent-');
      const child2Id = /^Spawned child session (\S+)/.exec(res2.output)![1]!;

      const wait2 = await waitTool.execute({ childSessionId: child2Id, timeoutMs: 10_000 }, toolCtx);
      expect(wait2.ok).toBe(true);
      expect(wait2.output).toContain('worktree=');
      expect(wait2.output).toContain('branch=gv/subagent-');
      expect(wait2.output).toContain('finished:do parallel work');
      expect(childTurnCount).toBeGreaterThanOrEqual(1);
    } finally {
      firstChildRelease();
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
