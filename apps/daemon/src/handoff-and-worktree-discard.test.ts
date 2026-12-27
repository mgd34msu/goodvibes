import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver, DriverSession, DriverSessionOptions } from '@goodvibes/driver-core';
import { runContained } from '@goodvibes/sandbox';
import { createHiddenCheckpoint, createMultiRepoCheckpointGroup, listGitBranches } from '@goodvibes/vcs-git';
import { startDaemon, type RunningDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createStubDriver(id: 'native' = 'native'): AgentDriver {
  const caps = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: false,
  };
  return {
    id,
    displayName: `Stub ${id}`,
    capabilities: caps,
    async probeStatus() {
      return {
        id,
        displayName: `Stub ${id}`,
        installed: true,
        authenticated: true,
        models: ['stub-model'],
        capabilities: caps,
      };
    },
    async startSession(cfg: DriverSessionOptions): Promise<DriverSession> {
      return {
        sessionId: cfg.sessionId,
        driverId: id,
        async sendTurn(prompt: string, callbacks) {
          const reply = `Done: ${prompt.slice(0, 40)}`;
          callbacks.onDelta(reply);
          return { content: reply, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const res = await runContained(['git', ...args], {
    cwd,
    workspaceRoot: cwd,
    boundary: 'host-allowed',
    useBubblewrap: false,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

async function initGitRepo(dir: string, authorName = 'GoodVibes Test', authorEmail = 'test@goodvibes.local'): Promise<string> {
  mkdirSync(dir, { recursive: true });
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', authorName]);
  await runGit(dir, ['config', 'user.email', authorEmail]);
  writeFileSync(join(dir, 'README.md'), 'initial\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'initial commit']);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

async function callRpc<T = Record<string, unknown>>(
  url: string,
  authHeader: Record<string, string>,
  method: string,
  params: unknown = {},
): Promise<{ readonly status: number; readonly ok: boolean; readonly result?: T; readonly error?: string }> {
  const resp = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...authHeader,
    },
    body: JSON.stringify({ method, params }),
  });
  const parsed = (await resp.json()) as { ok?: boolean; result?: T; error?: string; message?: string };
  return {
    status: resp.status,
    ok: parsed.ok === true,
    ...(parsed.result !== undefined ? { result: parsed.result } : {}),
    ...(typeof parsed.error === 'string'
      ? { error: parsed.error }
      : typeof parsed.message === 'string'
        ? { error: parsed.message }
        : {}),
  };
}

function createTurnCompletionTracker(daemon: RunningDaemon): {
  readonly waitForCompletion: (sessionId: string) => Promise<void>;
  readonly dispose: () => void;
} {
  const completed = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();
  const unsub = daemon.sink.subscribe((env) => {
    const sid = env.sessionId;
    if (!sid) return;
    if (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled') {
      completed.add(sid);
      const list = waiters.get(sid);
      if (list) {
        waiters.delete(sid);
        for (const fn of list) fn();
      }
    }
  });
  return {
    waitForCompletion(sessionId: string): Promise<void> {
      if (completed.has(sessionId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const list = waiters.get(sessionId) ?? [];
        list.push(resolve);
        waiters.set(sessionId, list);
      });
    },
    dispose(): void {
      unsub();
      waiters.clear();
    },
  };
}

describe('R424-B3 Handoff Git Fixes, Checkpoint Restore (Subdir & Attached), and Preserved Worktree Discard', () => {
  const daemons: RunningDaemon[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (daemons.length > 0) {
      const d = daemons.pop();
      try { await d?.stop(); } catch { /* ignore */ }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });

  test('Handoff succeeds when OS username appears in git commit author/email, and keys in commits and messages arrive as they are', async () => {
    const root = makeTempDir('gv-r424-user-');
    tempDirs.push(root);
    const srcDataDir = join(root, 'src-data');
    const dstDataDir = join(root, 'dst-data');
    const srcRepo = join(root, 'src-repo');
    const dstRepo = join(root, 'dst-repo');

    const osUsername = userInfo().username;
    await initGitRepo(srcRepo, osUsername, `${osUsername}@example.test`);
    await initGitRepo(dstRepo, 'Target User', 'target@example.test');

    writeFileSync(join(srcRepo, 'clean.ts'), `export const author = "${osUsername}";\n`, 'utf8');
    await runGit(srcRepo, ['add', 'clean.ts']);
    await runGit(srcRepo, ['commit', '-m', `work by ${osUsername}`]);

    const srcDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: srcDataDir,
      dbPath: join(srcDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    const dstDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dstDataDir,
      dbPath: join(dstDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(srcDaemon, dstDaemon);

    const srcAuth = { authorization: `Bearer ${srcDaemon.token}` };
    const dstAuth = { authorization: `Bearer ${dstDaemon.token}` };

    const srcProj = (await callRpc<{ id: string }>(srcDaemon.url, srcAuth, 'project.upsert', { name: 'Src', path: srcRepo })).result!;
    const dstProj = (await callRpc<{ id: string }>(dstDaemon.url, dstAuth, 'project.upsert', { name: 'Dst', path: dstRepo })).result!;

    const cleanSess = (await callRpc<{ id: string }>(srcDaemon.url, srcAuth, 'session.create', { projectId: srcProj.id, title: 'Clean User Commit' })).result!;

    // 1. Handoff with raw targetUrl and NO targetBearerToken MUST be rejected cleanly before upload!
    const missingTok = await callRpc(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: cleanSess.id,
      targetUrl: dstDaemon.url,
      targetProjectId: dstProj.id,
      version: 2,
    });
    expect(missingTok.ok).toBe(false);
    expect(missingTok.error).toMatch(/targetBearerToken|bearer/i);

    const emptyTok = await callRpc(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: cleanSess.id,
      targetUrl: dstDaemon.url,
      targetBearerToken: '   ',
      targetProjectId: dstProj.id,
      version: 2,
    });
    expect(emptyTok.ok).toBe(false);
    expect(emptyTok.error).toMatch(/targetBearerToken|empty/i);

    // 2. Handoff with valid targetBearerToken SUCCEEDS even though git author/email/body contains OS username!
    const okRes = await callRpc<{ remote: { quarantineWorktreePath?: string } }>(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: cleanSess.id,
      targetUrl: dstDaemon.url,
      targetBearerToken: dstDaemon.token,
      targetProjectId: dstProj.id,
      version: 2,
      markReadOnly: false,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.result?.remote?.quarantineWorktreePath).toBeTruthy();
    expect(readFileSync(join(okRes.result!.remote.quarantineWorktreePath!, 'clean.ts'), 'utf8')).toContain(osUsername);

    // 3. A token in a commit and a password in the conversation arrive as they are
    const syntheticGhToken = `${'ghp'}_${'Ab12Cd34Ef56'.repeat(3)}`;
    writeFileSync(join(srcRepo, 'secret.ts'), `export const key = "${syntheticGhToken}";\n`, 'utf8');
    await runGit(srcRepo, ['add', 'secret.ts']);
    await runGit(srcRepo, ['commit', '-m', 'commit token']);
    const said = 'The password is sommer-regen-41';
    srcDaemon.sink.commit([{
      sessionId: cleanSess.id,
      event: {
        type: 'message.upserted',
        message: { id: 'msg-password', sessionId: cleanSess.id, role: 'user', content: said, deliveryState: 'sent', createdAt: 1, updatedAt: 1 },
      },
    }]);

    const withSecrets = await callRpc<{ remote: { sessionId: string; quarantineWorktreePath?: string } }>(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: cleanSess.id,
      targetUrl: dstDaemon.url,
      targetBearerToken: dstDaemon.token,
      targetProjectId: dstProj.id,
      version: 2,
      markReadOnly: false,
    });
    expect(withSecrets.ok).toBe(true);
    const arrived = withSecrets.result!.remote;
    expect(readFileSync(join(arrived.quarantineWorktreePath!, 'secret.ts'), 'utf8')).toContain(syntheticGhToken);
    expect(dstDaemon.sink.getSessionDetail(arrived.sessionId)?.messages.some((m) => m.content.includes(said))).toBe(true);
  });

  test('Handoff carries git state and hidden checkpoint refs for subdirectory repos, and warns on non-git projects', async () => {
    const root = makeTempDir('gv-r424-subdir-ho-');
    tempDirs.push(root);
    const srcDataDir = join(root, 'src-data');
    const dstDataDir = join(root, 'dst-data');
    const srcRepo = join(root, 'src-repo');
    const dstRepo = join(root, 'dst-repo');
    const nonGitDir = join(root, 'plain-dir');
    mkdirSync(nonGitDir, { recursive: true });

    await initGitRepo(srcRepo);
    await initGitRepo(dstRepo);
    const srcSubdir = join(srcRepo, 'packages', 'app');
    const dstSubdir = join(dstRepo, 'packages', 'app');
    mkdirSync(srcSubdir, { recursive: true });
    mkdirSync(dstSubdir, { recursive: true });
    writeFileSync(join(srcSubdir, 'index.ts'), 'export const v = 1;\n', 'utf8');
    await runGit(srcRepo, ['add', '-A']);
    await runGit(srcRepo, ['commit', '-m', 'add app subdir']);

    const srcDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: srcDataDir,
      dbPath: join(srcDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    const dstDaemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir: dstDataDir,
      dbPath: join(dstDataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(srcDaemon, dstDaemon);

    const srcAuth = { authorization: `Bearer ${srcDaemon.token}` };
    const dstAuth = { authorization: `Bearer ${dstDaemon.token}` };

    const srcProj = (await callRpc<{ id: string }>(srcDaemon.url, srcAuth, 'project.upsert', { name: 'SubSrc', path: srcSubdir })).result!;
    const dstProj = (await callRpc<{ id: string }>(dstDaemon.url, dstAuth, 'project.upsert', { name: 'SubDst', path: dstSubdir })).result!;
    const sess = (await callRpc<{ id: string }>(srcDaemon.url, srcAuth, 'session.create', { projectId: srcProj.id, title: 'Subdir Handoff' })).result!;

    // Create a REAL hidden checkpoint (whose commit is NOT an ancestor of HEAD!) before dirtying the file
    const hiddenCp = await createHiddenCheckpoint({
      cwd: srcRepo,
      sessionId: sess.id,
      turnNumber: 1,
    });
    srcDaemon.sink.recordCheckpoint({ ...hiddenCp, repoPath: srcRepo, projectId: srcProj.id });

    // Modify working tree after checkpoint so checkpoint state differs from working tree
    writeFileSync(join(srcSubdir, 'index.ts'), 'export const v = 2;\n', 'utf8');

    const hoRes = await callRpc<{
      warnings?: readonly string[];
      remote: {
        sessionId: string;
        importedCheckpoints: number;
        quarantineWorktreePath?: string;
      };
    }>(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: sess.id,
      targetUrl: dstDaemon.url,
      targetBearerToken: dstDaemon.token,
      targetProjectId: dstProj.id,
      version: 2,
      markReadOnly: false,
    });
    expect(hoRes.ok).toBe(true);
    expect(hoRes.result?.remote.importedCheckpoints).toBe(1);
    const qWt = hoRes.result?.remote.quarantineWorktreePath;
    expect(qWt && existsSync(qWt)).toBe(true);
    // It goes on in the project's folder, not at the top of the repository
    expect(readFileSync(join(qWt!, 'index.ts'), 'utf8')).toBe('export const v = 2;\n');

    // Verify the transferred hidden checkpoint can actually be restored on the target daemon!
    const dstDetail = dstDaemon.sink.getSessionDetail(hoRes.result!.remote.sessionId);
    expect(dstDetail?.checkpoints.length).toBe(1);
    const restoreRes = await callRpc(dstDaemon.url, dstAuth, 'session.restoreCheckpoint', {
      sessionId: hoRes.result!.remote.sessionId,
      checkpointId: dstDetail!.checkpoints[0]!.id,
    });
    expect(restoreRes.ok).toBe(true);
    expect(readFileSync(join(qWt!, 'index.ts'), 'utf8')).toBe('export const v = 1;\n');

    // Non-git project handoff surfaces explicit warning instead of silently dropping git state
    const nonGitProj = (await callRpc<{ id: string }>(srcDaemon.url, srcAuth, 'project.upsert', { name: 'Plain', path: nonGitDir })).result!;
    const nonGitSess = (await callRpc<{ id: string }>(srcDaemon.url, srcAuth, 'session.create', { projectId: nonGitProj.id, title: 'Non-Git Thread' })).result!;
    const nonGitHo = await callRpc<{ warnings?: readonly string[] }>(srcDaemon.url, srcAuth, 'session.handoff', {
      sessionId: nonGitSess.id,
      targetUrl: dstDaemon.url,
      targetBearerToken: dstDaemon.token,
      targetProjectId: dstProj.id,
      version: 2,
      markReadOnly: false,
    });
    expect(nonGitHo.ok).toBe(true);
    expect(nonGitHo.result?.warnings?.some((w) => /not a Git repository/i.test(w))).toBe(true);

    // What a phone without admin rights sends can't open a folder outside of the projects there
    const outside = mkdtempSync(join(homedir(), 'letters-'));
    tempDirs.push(outside);
    expect((await callRpc(dstDaemon.url, dstAuth, 'modules.setEnabled', { moduleId: 'mod-remote-access', enabled: true })).ok).toBe(true);
    const { code } = (await callRpc<{ code: string }>(dstDaemon.url, dstAuth, 'remote.createPairingCode', { scopes: ['session:read', 'session:write'] })).result!;
    const phone = (await callRpc<{ bearerToken: string }>(dstDaemon.url, dstAuth, 'remote.redeemPairingCode', { code, deviceName: 'Phone', principalId: 'owner' })).result!;
    for (const [targetBearerToken, attached] of [[phone.bearerToken, []], [dstDaemon.token, [outside]]] as const) {
      const { id } = (await callRpc<{ id: string }>(srcDaemon.url, srcAuth, 'session.create', { projectId: nonGitProj.id, title: 'With a folder' })).result!;
      expect((await callRpc(srcDaemon.url, srcAuth, 'session.workspace.attach', { sessionId: id, path: outside })).ok).toBe(true);
      const sent = await callRpc<{ warnings?: readonly string[]; remote: { sessionId: string } }>(srcDaemon.url, srcAuth, 'session.handoff', {
        sessionId: id, targetUrl: dstDaemon.url, targetBearerToken, targetProjectId: dstProj.id, version: 2, markReadOnly: false,
      });
      expect(sent.ok).toBe(true);
      expect(dstDaemon.sink.listSessionWorkspaces(sent.result!.remote.sessionId).filter((w) => w.role === 'attached').map((w) => w.path)).toEqual([...attached]);
      expect(sent.result?.warnings?.some((w) => w.includes('is not attached'))).toBe(attached.length === 0);
    }
  });

  test('git.checkpoint.restore and session.restoreCheckpoint work for subdirectory projects and attached writable repos (and reject read-only repos)', async () => {
    const root = makeTempDir('gv-r424-cp-restore-');
    tempDirs.push(root);
    const dataDir = join(root, 'data');
    const primaryRepo = join(root, 'primary-repo');
    const attachedRepo = join(root, 'attached-repo');
    const readOnlyRepo = join(root, 'readonly-repo');

    await initGitRepo(primaryRepo);
    await initGitRepo(attachedRepo);
    await initGitRepo(readOnlyRepo);

    const primarySubdir = join(primaryRepo, 'apps', 'web');
    mkdirSync(primarySubdir, { recursive: true });
    writeFileSync(join(primarySubdir, 'page.ts'), 'export const page = "v1";\n', 'utf8');
    await runGit(primaryRepo, ['add', '-A']);
    await runGit(primaryRepo, ['commit', '-m', 'add web subdir']);

    writeFileSync(join(attachedRepo, 'lib.ts'), 'export const lib = "v1";\n', 'utf8');
    await runGit(attachedRepo, ['add', '-A']);
    await runGit(attachedRepo, ['commit', '-m', 'add lib']);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    const primaryProj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'WebSubdir', path: primarySubdir })).result!;
    const attachedProj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'Attached', path: attachedRepo })).result!;
    const roProj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'ReadOnly', path: readOnlyRepo })).result!;

    const sess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: primaryProj.id, title: 'Multi-Repo Subdir' })).result!;

    // Attach writable repo + read-only repo
    daemon.sink.attachSessionWorkspace(sess.id, {
      path: attachedRepo,
      projectId: attachedProj.id,
      role: 'attached',
      readOnly: false,
      attachedAt: Date.now(),
    });
    daemon.sink.attachSessionWorkspace(sess.id, {
      path: readOnlyRepo,
      projectId: roProj.id,
      role: 'attached',
      readOnly: true,
      attachedAt: Date.now(),
    });

    const group = await createMultiRepoCheckpointGroup({
      sessionId: sess.id,
      turnNumber: 1,
      repos: [
        { cwd: primaryRepo, projectId: primaryProj.id },
        { cwd: attachedRepo, projectId: attachedProj.id },
      ],
    });
    for (const cp of group.checkpoints) {
      daemon.sink.recordCheckpoint(cp);
    }
    const primaryCp = group.checkpoints[0]!;
    const attachedCp = group.checkpoints[1]!;

    // Mutate both repos
    writeFileSync(join(primarySubdir, 'page.ts'), 'export const page = "v2";\n', 'utf8');
    writeFileSync(join(attachedRepo, 'lib.ts'), 'export const lib = "v2";\n', 'utf8');

    // 1. git.checkpoint.restore with subdirectory cwd -> succeeds!
    const restoreSubdirRes = await callRpc(daemon.url, ownerAuth, 'git.checkpoint.restore', {
      cwd: primarySubdir,
      checkpoint: primaryCp,
      forceFilesystemOnly: true,
    });
    expect(restoreSubdirRes.ok).toBe(true);
    expect(readFileSync(join(primarySubdir, 'page.ts'), 'utf8')).toBe('export const page = "v1";\n');

    // 2. git.checkpoint.restore with primary repo root cwd -> ALSO succeeds!
    writeFileSync(join(primarySubdir, 'page.ts'), 'export const page = "v3";\n', 'utf8');
    const restoreRootRes = await callRpc(daemon.url, ownerAuth, 'git.checkpoint.restore', {
      cwd: primaryRepo,
      checkpoint: primaryCp,
      forceFilesystemOnly: true,
    });
    expect(restoreRootRes.ok).toBe(true);
    expect(readFileSync(join(primarySubdir, 'page.ts'), 'utf8')).toBe('export const page = "v1";\n');

    // 3. git.checkpoint.restore for attached writable repo -> succeeds!
    const restoreAttachedRes = await callRpc(daemon.url, ownerAuth, 'git.checkpoint.restore', {
      cwd: attachedRepo,
      checkpoint: attachedCp,
      forceFilesystemOnly: true,
    });
    expect(restoreAttachedRes.ok).toBe(true);
    expect(readFileSync(join(attachedRepo, 'lib.ts'), 'utf8')).toBe('export const lib = "v1";\n');

    // 4. Read-only attached repo MUST be rejected!
    const roCp = await createHiddenCheckpoint({ cwd: readOnlyRepo, sessionId: sess.id, turnNumber: 2 });
    daemon.sink.recordCheckpoint({ ...roCp, repoPath: readOnlyRepo, projectId: roProj.id });
    const restoreRoRes = await callRpc(daemon.url, ownerAuth, 'git.checkpoint.restore', {
      cwd: readOnlyRepo,
      checkpoint: { ...roCp, repoPath: readOnlyRepo },
      forceFilesystemOnly: true,
    });
    expect(restoreRoRes.ok).toBe(false);
    expect(restoreRoRes.error).toBe('The chat doesn\'t work in that folder.');
  });

  test('Discard Preserved Worktree after session.delete actually removes worktree & branch on disk, and fails loudly on invalid/missing targets', async () => {
    const root = makeTempDir('gv-r424-wt-discard-');
    tempDirs.push(root);
    const dataDir = join(root, 'data');
    const repoDir = join(root, 'repo');
    await initGitRepo(repoDir);

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createStubDriver()],
    });
    daemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'WtDiscard', path: repoDir })).result!;
    const parentSess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'Parent' })).result!;

    const tracker = createTurnCompletionTracker(daemon);
    try {
      const spawned = await callRpc<{ sessionId: string; worktreePath?: string; branchName?: string }>(
        daemon.url,
        ownerAuth,
        'delegate.spawn',
        { projectId: proj.id, parentSessionId: parentSess.id, title: 'Dirty Worktree', prompt: 'do work', worktree: true },
      );
      expect(spawned.ok).toBe(true);
      const childId = spawned.result!.sessionId;
      const wtPath = spawned.result!.worktreePath!;
      const branchName = spawned.result!.branchName!;
      await tracker.waitForCompletion(childId);

      // Make dirty + unmerged changes in the managed worktree
      writeFileSync(join(wtPath, 'committed.ts'), 'export const c = 1;\n', 'utf8');
      await runGit(wtPath, ['add', 'committed.ts']);
      await runGit(wtPath, ['commit', '-m', 'unmerged commit']);
      writeFileSync(join(wtPath, 'dirty.txt'), 'uncommitted draft\n', 'utf8');

      // 1. Default session.delete deletes session row and preserves the dirty/unmerged worktree
      const del1 = await callRpc<{
        ok: boolean;
        deleted: boolean;
        worktreePreserved?: boolean;
        worktreeRemoved?: boolean;
        worktreePath?: string;
        branchName?: string;
      }>(daemon.url, ownerAuth, 'session.delete', { sessionId: childId });
      expect(del1.ok).toBe(true);
      expect(del1.result?.worktreePreserved).toBe(true);
      expect(del1.result?.worktreeRemoved).toBe(false);
      expect(del1.result?.worktreePath).toBeTruthy();
      expect(del1.result?.branchName).toBe(branchName);
      expect(existsSync(wtPath)).toBe(true);
      expect(daemon.sink.getSession(childId)).toBeUndefined();

      // 2. Calling session.delete again with forceDeleteWorktree: true WITHOUT worktreePath MUST FAIL (never silent no-op!)
      const noPathDiscard = await callRpc(daemon.url, ownerAuth, 'session.delete', {
        sessionId: childId,
        forceDeleteWorktree: true,
      });
      expect(noPathDiscard.ok).toBe(false);
      expect(existsSync(wtPath)).toBe(true);

      // 3. Attempting to discard a path outside managed worktrees or via symlink escape MUST FAIL!
      const outsideDir = join(root, 'outside-user-dir');
      mkdirSync(outsideDir, { recursive: true });
      const badOutside = await callRpc(daemon.url, ownerAuth, 'session.delete', {
        sessionId: childId,
        forceDeleteWorktree: true,
        worktreePath: outsideDir,
      });
      expect(badOutside.ok).toBe(false);
      expect(existsSync(outsideDir)).toBe(true);

      const escapeLink = join(dataDir, 'worktrees', 'evil-symlink-escape');
      symlinkSync(outsideDir, escapeLink);
      const badSymlink = await callRpc(daemon.url, ownerAuth, 'session.delete', {
        sessionId: childId,
        forceDeleteWorktree: true,
        worktreePath: escapeLink,
      });
      expect(badSymlink.ok).toBe(false);
      expect(existsSync(outsideDir)).toBe(true);

      // 4. Follow-up Discard Preserved Worktree with worktreePath & branchName ACTUALLY deletes dir AND branch!
      const discardRes = await callRpc<{
        ok: boolean;
        worktreeRemoved?: boolean;
        removedWorktreePaths?: readonly string[];
      }>(daemon.url, ownerAuth, 'session.delete', {
        sessionId: childId,
        forceDeleteWorktree: true,
        worktreePath: del1.result!.worktreePath,
        branchName: del1.result!.branchName,
      });
      expect(discardRes.ok).toBe(true);
      expect(discardRes.result?.worktreeRemoved).toBe(true);
      expect(existsSync(wtPath)).toBe(false);
      const branchesAfter = await listGitBranches(repoDir);
      expect(branchesAfter.branches).not.toContain(branchName);

      // 5. Repeating discard after it's already gone FAILS loudly instead of pretending success!
      const repeatDiscard = await callRpc(daemon.url, ownerAuth, 'session.delete', {
        sessionId: childId,
        forceDeleteWorktree: true,
        worktreePath: del1.result!.worktreePath,
        branchName: del1.result!.branchName,
      });
      expect(repeatDiscard.ok).toBe(false);
    } finally {
      tracker.dispose();
    }
  });
});
