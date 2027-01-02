import { afterEach, describe, expect, test } from 'bun:test';
import { createHash, createSign, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentDriver } from '@goodvibes/driver-core';
import { runContained } from '@goodvibes/sandbox';
import { pruneOrphanManagedWorktrees } from '@goodvibes/vcs-git';
import { startDaemon, type RunningDaemon } from './server.ts';

const tmpDirs: string[] = [];
const daemons: RunningDaemon[] = [];
const servers: Array<{ stop: (closeActive?: boolean) => void }> = [];

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.stop().catch(() => {});
  }
  while (servers.length > 0) {
    try { servers.pop()!.stop(true); } catch { /* ignore */ }
  }
  while (tmpDirs.length > 0) {
    rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function b64url(input: string | Buffer): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function extractCookieValue(setCookies: readonly string[], name: string): string {
  for (const header of setCookies) {
    const first = header.split(';', 1)[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq).trim() === name) {
      return first.slice(eq + 1).trim();
    }
  }
  return '';
}

async function initGitRepo(dir: string, initialFiles?: Record<string, string>): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
  const files = initialFiles ?? { 'README.md': 'v1\n' };
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
  await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });
}

async function callRpc<T = unknown>(
  baseUrl: string,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly ok: boolean; readonly result?: T | undefined; readonly error?: string | undefined }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ method, params }),
  });
  const rawText = await resp.text();
  let body: { ok?: boolean; result?: T; error?: string; message?: string } = {};
  try {
    body = JSON.parse(rawText) as { ok?: boolean; result?: T; error?: string; message?: string };
  } catch {
    body = { error: rawText };
  }
  return {
    status: resp.status,
    ok: resp.ok && body.ok === true,
    result: body.result,
    error: body.error ?? body.message,
  };
}

function createEchoApprovalStubDriver(options?: {
  readonly onApprovalCheck?: (info: { readonly sessionId: string; readonly prompt: string; readonly approved: boolean; readonly reason?: string }) => void;
}): AgentDriver {
  return {
    id: 'native',
    displayName: 'TrackA Stub Native',
    capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
    async probeStatus() {
      return {
        id: 'native',
        displayName: 'TrackA Stub Native',
        installed: true,
        authenticated: true,
        models: ['openai/gpt-5'],
        capabilities: this.capabilities,
      };
    },
    async startSession(opts) {
      return {
        driverId: 'native',
        sessionId: opts.sessionId,
        async sendTurn(prompt, callbacks) {
          if (prompt.includes('REQUEST_EXEC_APPROVAL')) {
            const res = await callbacks.onApprovalDetailed?.({
              callId: `call_${Date.now().toString(36)}`,
              toolName: 'exec',
              riskClass: 'exec',
              summary: 'Run echo test',
              command: 'echo hello',
            });
            options?.onApprovalCheck?.({
              sessionId: opts.sessionId,
              prompt,
              approved: Boolean(res?.approved),
              ...(res?.reason ? { reason: res.reason } : {}),
            });
            return {
              content: res?.approved ? 'EXEC_APPROVED' : `EXEC_DENIED:${res?.reason ?? ''}`,
              cancelled: false,
            };
          }
          return { content: `ACK:${prompt.slice(0, 40)}`, cancelled: false };
        },
        async interrupt() {},
        async stop() {},
      };
    },
  };
}

function createTurnCompletionTracker(daemon: RunningDaemon) {
  const completedBySession = new Map<string, string>();
  const approvalBySession = new Map<string, string>();
  const waiters = new Set<() => void>();
  const unsub = daemon.sink.subscribe((env) => {
    if (env.event.type === 'turn.completed' && env.sessionId) {
      completedBySession.set(env.sessionId, env.event.content);
      for (const w of waiters) w();
    } else if (env.event.type === 'approval.requested' && env.sessionId) {
      approvalBySession.set(env.sessionId, env.event.approval.id);
      for (const w of waiters) w();
    }
  });
  const waitForCompletion = (sessionId: string): Promise<string> => {
    const existing = completedBySession.get(sessionId);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<string>((resolve) => {
      const check = (): void => {
        const val = completedBySession.get(sessionId);
        if (val !== undefined) {
          waiters.delete(check);
          resolve(val);
        }
      };
      waiters.add(check);
    });
  };
  const waitForApproval = (sessionId: string): Promise<string> => {
    const existing = approvalBySession.get(sessionId);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise<string>((resolve) => {
      const check = (): void => {
        const val = approvalBySession.get(sessionId);
        if (val !== undefined) {
          waiters.delete(check);
          resolve(val);
        }
      };
      waiters.add(check);
    });
  };
  return { waitForCompletion, waitForApproval, dispose: unsub };
}

describe('Track A R423 audit fixes', () => {
  test('Item 1: OIDC allowedEmails/allowedEmailDomains persist, reject unknown fields (.strict), enforce login allowlist, and revoke sessions on allowlist change', async () => {
    const root = makeTmpDir('gv-r423-oidc-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pubJwk = publicKey.export({ format: 'jwk' });
    const kid = 'r423-oidc-key-1';
    const signJwt = (payload: Record<string, unknown>): string => {
      const headerPart = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
      const payloadPart = b64url(JSON.stringify(payload));
      const signer = createSign('RSA-SHA256');
      signer.update(`${headerPart}.${payloadPart}`);
      const sig = signer.sign(privateKey);
      return `${headerPart}.${payloadPart}.${b64url(sig)}`;
    };

    let issuerBase = '';
    let lastNonce = '';
    let lastCodeChallenge = '';
    let lastClientId = '';
    let nextEmail = 'bob@corp.test';
    let nextSub = 'sub-bob';

    const idpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/.well-known/openid-configuration') {
          return Response.json({
            issuer: issuerBase,
            authorization_endpoint: `${issuerBase}/authorize`,
            token_endpoint: `${issuerBase}/token`,
            jwks_uri: `${issuerBase}/jwks.json`,
          });
        }
        if (url.pathname === '/jwks.json') {
          return Response.json({ keys: [{ ...pubJwk, kid, use: 'sig', alg: 'RS256' }] });
        }
        if (url.pathname === '/token' && req.method === 'POST') {
          const form = new URLSearchParams(await req.text());
          const verifier = form.get('code_verifier') ?? '';
          const computed = b64url(createHash('sha256').update(verifier).digest());
          if (computed !== lastCodeChallenge) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          }
          const nowSec = Math.floor(Date.now() / 1000);
          return Response.json({
            token_type: 'Bearer',
            access_token: 'stub-access',
            id_token: signJwt({
              iss: issuerBase,
              sub: nextSub,
              aud: lastClientId,
              exp: nowSec + 300,
              nonce: lastNonce,
              email: nextEmail,
              email_verified: true,
              name: 'Test User',
            }),
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    });
    servers.push(idpServer);
    issuerBase = `http://127.0.0.1:${idpServer.port}`;

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createEchoApprovalStubDriver()],
    });
    daemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    // 1. Unknown fields MUST be rejected by `.strict()` instead of silently dropped
    const badCfg = await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: issuerBase,
      clientId: 'gv-r423-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      allowInsecureLoopback: true,
      bogusFieldThatMustNotBeDropped: ['oops'],
    });
    expect(badCfg.ok).toBe(false);

    // 2. Valid configure with allowedEmails + allowedEmailDomains persists and echoes in status
    const okCfg = await callRpc<{
      ok: boolean;
      allowedEmails?: readonly string[];
      allowedEmailDomains?: readonly string[];
    }>(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: issuerBase,
      clientId: 'gv-r423-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      allowedEmails: ['alice@partner.test'],
      allowedEmailDomains: ['corp.test'],
      defaultRole: 'viewer',
      allowInsecureLoopback: true,
    });
    expect(okCfg.ok).toBe(true);
    expect(okCfg.result?.allowedEmails).toEqual(['alice@partner.test']);
    expect(okCfg.result?.allowedEmailDomains).toEqual(['corp.test']);

    const status = await callRpc<{
      configured: boolean;
      allowedEmails?: readonly string[];
      allowedEmailDomains?: readonly string[];
    }>(daemon.url, ownerAuth, 'auth.oidc.status', {});
    expect(status.ok).toBe(true);
    expect(status.result?.allowedEmails).toEqual(['alice@partner.test']);
    expect(status.result?.allowedEmailDomains).toEqual(['corp.test']);

    const runOidcLogin = async (email: string, sub: string) => {
      nextEmail = email;
      nextSub = sub;
      const startResp = await fetch(`${daemon.url}/api/auth/oidc/start`, { redirect: 'manual' });
      expect(startResp.status).toBe(302);
      const authUrl = new URL(startResp.headers.get('location') ?? '');
      lastCodeChallenge = authUrl.searchParams.get('code_challenge') ?? '';
      lastNonce = authUrl.searchParams.get('nonce') ?? '';
      lastClientId = authUrl.searchParams.get('client_id') ?? '';
      const state = authUrl.searchParams.get('state') ?? '';
      const txCookie = extractCookieValue(startResp.headers.getSetCookie(), 'gv_oidc_tx');
      return fetch(`${daemon.url}/api/auth/oidc/callback?code=c1&state=${encodeURIComponent(state)}`, {
        redirect: 'manual',
        headers: {
          accept: 'application/json',
          cookie: `gv_oidc_tx=${txCookie}`,
        },
      });
    };

    // 3. Disallowed email MUST fail closed at OIDC callback
    const deniedResp = await runOidcLogin('eve@outsider.test', 'sub-eve');
    expect(deniedResp.status).toBe(401);

    // 4. Allowed domain email signs in and gets a working session cookie
    const allowedResp = await runOidcLogin('bob@corp.test', 'sub-bob');
    expect(allowedResp.status).toBe(200);
    const sessionCookie = extractCookieValue(allowedResp.headers.getSetCookie(), 'gv_session');
    expect(sessionCookie.length).toBeGreaterThan(8);

    const whoamiBefore = await callRpc(
      daemon.url,
      { cookie: `gv_session=${sessionCookie}`, origin: daemon.url },
      'session.search',
      { query: 'probe' },
    );
    expect(whoamiBefore.status).toBe(200);

    // 5. Tightening allowedEmailDomains MUST immediately revoke Bob's active OIDC session
    const tightenedCfg = await callRpc(daemon.url, ownerAuth, 'auth.oidc.configure', {
      enabled: true,
      issuerUrl: issuerBase,
      clientId: 'gv-r423-client',
      redirectUri: `${daemon.url}/api/auth/oidc/callback`,
      allowedEmails: ['alice@partner.test'],
      allowedEmailDomains: ['strict-only.test'],
      defaultRole: 'viewer',
      allowInsecureLoopback: true,
    });
    expect(tightenedCfg.ok).toBe(true);

    const whoamiAfter = await callRpc(
      daemon.url,
      { cookie: `gv_session=${sessionCookie}`, origin: daemon.url },
      'session.search',
      { query: 'probe' },
    );
    expect(whoamiAfter.status).toBe(401);
  });

  test('Item 2: session.delete preserves dirty or unmerged managed worktrees unless forceDeleteWorktree is true, and v1 handoff preserves unmerged commits', async () => {
    const root = makeTmpDir('gv-r423-wt-delete-');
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
      customDrivers: [createEchoApprovalStubDriver()],
    });
    daemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'WtRepo', path: repoDir })).result!;
    const parentSess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'Parent' })).result!;

    const tracker = createTurnCompletionTracker(daemon);
    try {
      const spawnAndSettle = async (title: string): Promise<{ sessionId: string; worktreePath: string; branchName: string }> => {
        const res = await callRpc<{ sessionId: string; worktreePath?: string; branchName?: string }>(
          daemon.url,
          ownerAuth,
          'delegate.spawn',
          { projectId: proj.id, parentSessionId: parentSess.id, title, prompt: 'quick task', worktree: true },
        );
        expect(res.ok).toBe(true);
        const sid = res.result!.sessionId;
        await tracker.waitForCompletion(sid);
        return {
          sessionId: sid,
          worktreePath: res.result!.worktreePath!,
          branchName: res.result!.branchName!,
        };
      };

      // Case A: Clean working tree with 1 unmerged commit -> preserved on default session.delete!
      const childA = await spawnAndSettle('Unmerged Commit Child');
      writeFileSync(join(childA.worktreePath, 'feature.ts'), 'export const x = 1;\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: childA.worktreePath, workspaceRoot: childA.worktreePath });
      await runContained(['git', 'commit', '-m', 'unmerged feature'], { cwd: childA.worktreePath, workspaceRoot: childA.worktreePath });

      const delA = await callRpc<{
        ok: boolean;
        deleted: boolean;
        worktreePreserved?: boolean;
        worktreePath?: string;
        branchName?: string;
        dirtyFilesCount?: number;
        unmergedCommitsCount?: number;
        warning?: string;
      }>(daemon.url, ownerAuth, 'session.delete', { sessionId: childA.sessionId });
      expect(delA.ok).toBe(true);
      expect(delA.result?.deleted).toBe(true);
      expect(delA.result?.worktreePreserved).toBe(true);
      expect(delA.result?.dirtyFilesCount).toBe(0);
      expect(delA.result?.unmergedCommitsCount).toBe(1);
      expect(delA.result?.warning).toMatch(/1 commit that is on no other branch: [0-9a-f]+ unmerged feature/);
      expect(existsSync(childA.worktreePath)).toBe(true);

      // Case B: Dirty uncommitted file -> preserved on default session.delete!
      const childB = await spawnAndSettle('Dirty Child');
      writeFileSync(join(childB.worktreePath, 'uncommitted.txt'), 'draft\n', 'utf8');
      const delB = await callRpc<{
        worktreePreserved?: boolean;
        dirtyFilesCount?: number;
        unmergedCommitsCount?: number;
      }>(daemon.url, ownerAuth, 'session.delete', { sessionId: childB.sessionId });
      expect(delB.ok).toBe(true);
      expect(delB.result?.worktreePreserved).toBe(true);
      expect(delB.result?.dirtyFilesCount).toBe(1);
      expect(existsSync(childB.worktreePath)).toBe(true);

      // Case C: Explicit forceDeleteWorktree: true removes worktree & branch even with unmerged commits
      const childC = await spawnAndSettle('Forced Delete Child');
      writeFileSync(join(childC.worktreePath, 'forced.txt'), 'will be deleted\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: childC.worktreePath, workspaceRoot: childC.worktreePath });
      await runContained(['git', 'commit', '-m', 'forced commit'], { cwd: childC.worktreePath, workspaceRoot: childC.worktreePath });
      const delC = await callRpc<{ ok: boolean; worktreePreserved?: boolean }>(
        daemon.url,
        ownerAuth,
        'session.delete',
        { sessionId: childC.sessionId, forceDeleteWorktree: true },
      );
      expect(delC.ok).toBe(true);
      expect(delC.result?.worktreePreserved).toBeUndefined();
      expect(existsSync(childC.worktreePath)).toBe(false);

      // Case D: session.handoff without its files, on a CLEAN managed worktree with 1 unmerged commit, MUST preserve it
      const childD = await spawnAndSettle('Handoff Child');
      writeFileSync(join(childD.worktreePath, 'handoff-commit.txt'), 'committed\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: childD.worktreePath, workspaceRoot: childD.worktreePath });
      await runContained(['git', 'commit', '-m', 'unmerged handoff work'], { cwd: childD.worktreePath, workspaceRoot: childD.worktreePath });

      // Stands for an older GoodVibes, which takes a chat in one request.
      const peerServer = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch: (req) => (new URL(req.url).pathname === '/api/handoff/upload'
          ? Response.json({ ok: true, sessionId: 'remote_sess_1' })
          : Response.json({ ok: false, code: 'METHOD_NOT_FOUND', message: 'Unknown RPC method' }, { status: 404 })),
      });
      servers.push(peerServer);

      const handoffRes = await callRpc<{
        ok: boolean;
        worktreePreserved?: boolean;
        unmergedCommitsCount?: number;
      }>(daemon.url, ownerAuth, 'session.handoff', {
        sessionId: childD.sessionId,
        targetUrl: `http://127.0.0.1:${peerServer.port}`,
        targetBearerToken: 'token-of-the-other-computer',
        includeDiff: false,
      });
      expect(handoffRes.ok).toBe(true);
      expect(handoffRes.result?.worktreePreserved).toBe(true);
      expect(handoffRes.result?.unmergedCommitsCount).toBe(1);
      // It goes on there only, and the worktree with what is nowhere else stays, whoever looks for left ones
      expect(daemon.sink.getSession(childD.sessionId)?.status).toBe('closed');
      const pruned = await pruneOrphanManagedWorktrees(repoDir, new Set(), { minAgeMs: 0, deleteBranches: true });
      expect(pruned.skippedDirtyPaths).toContain(childD.worktreePath);
      expect(existsSync(childD.worktreePath)).toBe(true);
    } finally {
      tracker.dispose();
    }
  });

  test('Item 3: interactive subagent and workflow sessions emit real approval.requested prompts while unattended triggers stay fail-closed', async () => {
    const root = makeTmpDir('gv-r423-approvals-');
    const dataDir = join(root, 'data');
    const wsDir = join(root, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const observed: Array<{ readonly sessionId: string; readonly approved: boolean; readonly reason?: string }> = [];
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createEchoApprovalStubDriver({ onApprovalCheck: (info) => observed.push(info) })],
    });
    daemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    expect((await callRpc(daemon.url, ownerAuth, 'permissions.setMode', { mode: 'ask' })).ok).toBe(true);
    const proj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'AppProj', path: wsDir })).result!;
    const parentSess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'Interactive Parent' })).result!;

    // 1. Interactive subagent emits a real approval.requested card and completes as approved
    const tracker = createTurnCompletionTracker(daemon);
    try {
      const spawnRes = await callRpc<{ sessionId: string }>(daemon.url, ownerAuth, 'delegate.spawn', {
        projectId: proj.id,
        parentSessionId: parentSess.id,
        title: 'Interactive Child',
        prompt: 'REQUEST_EXEC_APPROVAL',
      });
      expect(spawnRes.ok).toBe(true);
      const childId = spawnRes.result!.sessionId;

      const childApprovalId = await tracker.waitForApproval(childId);
      const resolveRes = await callRpc(daemon.url, ownerAuth, 'approval.resolve', {
        approvalId: childApprovalId,
        sessionId: childId,
        approved: true,
      });
      expect(resolveRes.ok).toBe(true);
      const childContent = await tracker.waitForCompletion(childId);
      expect(childContent).toBe('EXEC_APPROVED');

      // 2. Interactive workflow step ALSO emits a real approval.requested card and completes when approved
      expect((await callRpc(daemon.url, ownerAuth, 'modules.setEnabled', { moduleId: 'mod-workflows', enabled: true })).ok).toBe(true);
      const wfDef = await callRpc<{ id: string }>(daemon.url, ownerAuth, 'workflows.define', {
        id: 'wf_r423_interactive',
        name: 'Interactive Approval WF',
        steps: [{ id: 'step1', name: 'Exec Step', prompt: 'REQUEST_EXEC_APPROVAL' }],
      });
      expect(wfDef.ok).toBe(true);

      const wfApprovalPromise = new Promise<{ readonly sessionId: string; readonly approvalId: string }>((resolve) => {
        const unsub = daemon.sink.subscribe((e) => {
          if (e.sessionId && e.sessionId !== childId && e.event.type === 'approval.requested') {
            unsub();
            resolve({ sessionId: e.sessionId, approvalId: e.event.approval.id });
          }
        });
      });
      const wfRunPromise = callRpc<{ status: string; results: Array<{ output?: string }> }>(
        daemon.url,
        ownerAuth,
        'workflows.run',
        { workflowId: 'wf_r423_interactive', projectId: proj.id },
      );
      const wfApproval = await wfApprovalPromise;
      expect((await callRpc(daemon.url, ownerAuth, 'approval.resolve', {
        approvalId: wfApproval.approvalId,
        sessionId: wfApproval.sessionId,
        approved: true,
      })).ok).toBe(true);
      const wfRun = await wfRunPromise;
      expect(wfRun.ok).toBe(true);
      expect(wfRun.result?.status).toBe('completed');
      expect(wfRun.result?.results[0]?.output).toBe('EXEC_APPROVED');

      // 3. Truly unattended background trigger session remains fail-closed (no interactive owner present)
      const triggerSess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: proj.id, title: 'Background Trigger' })).result!;
      const gateRes = await daemon.engine.gateToolAction({
        sessionId: triggerSess.id,
        turnId: 'bg_turn_1',
        callId: 'bg_call_1',
        workspaceRoot: wsDir,
        toolName: 'exec',
        riskClass: 'exec',
        summary: 'Background cron command',
        command: 'echo bg',
        autonomous: true,
      });
      expect(gateRes.allowed).toBe(false);
      expect(gateRes.reason).toStartWith("Not run: it needs the user's approval");
    } finally {
      tracker.dispose();
    }
  });

  test('Items 5 & 6: subdirectory git checkpoints & worktrees, non-git worktree warning, and multi-repo session.restoreCheckpoint restores all repos in groupId', async () => {
    const root = makeTmpDir('gv-r423-subdir-multirepo-');
    const dataDir = join(root, 'data');
    const monoRepo = join(root, 'monorepo');
    const subApp = join(monoRepo, 'packages', 'app');
    const secondRepo = join(root, 'repo-b');
    const plainDir = join(root, 'non-git');

    await initGitRepo(monoRepo, { 'packages/app/index.ts': 'export const app = "v1";\n' });
    await initGitRepo(secondRepo, { 'lib.ts': 'export const lib = "v1";\n' });
    mkdirSync(plainDir, { recursive: true });

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      writeDiscoveryFile: false,
      managedPolicy: null,
      customDrivers: [createEchoApprovalStubDriver()],
    });
    daemons.push(daemon);
    const ownerAuth = { authorization: `Bearer ${daemon.token}` };

    // 1. Subdirectory project creates turn checkpoints of its own folder AND creates subdir worktree for subagent
    const tracker = createTurnCompletionTracker(daemon);
    try {
      const subProj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'SubApp', path: subApp })).result!;
      const subSess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: subProj.id, title: 'Subdir Session' })).result!;

      expect((await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: subSess.id, content: 'hello subdir' })).ok).toBe(true);
      await tracker.waitForCompletion(subSess.id);

      const subCps = daemon.sink.listCheckpoints(subSess.id);
      expect(subCps.length).toBeGreaterThanOrEqual(1);
      expect(realpathSync(subCps[0]!.repoPath!)).toBe(realpathSync(subApp));

      const subDelegate = await callRpc<{ sessionId: string; worktreePath?: string; branchName?: string }>(
        daemon.url,
        ownerAuth,
        'delegate.spawn',
        { projectId: subProj.id, parentSessionId: subSess.id, title: 'Subdir Isolated Child', prompt: 'work in subdir', worktree: true },
      );
      expect(subDelegate.ok).toBe(true);
      await tracker.waitForCompletion(subDelegate.result!.sessionId);
      expect(subDelegate.result?.worktreePath).toBeDefined();
      expect(subDelegate.result!.worktreePath!.endsWith(join('packages', 'app'))).toBe(true);
      expect(subDelegate.result!.branchName).toMatch(/^gv\/subagent-/);

      // 2. Non-git directory with worktree: true surfaces a clear warning instead of silently sharing
      const plainProj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'PlainDir', path: plainDir })).result!;
      const plainDelegate = await callRpc<{ sessionId: string; worktreePath?: string; warning?: string }>(
        daemon.url,
        ownerAuth,
        'delegate.spawn',
        { projectId: plainProj.id, title: 'Non-Git Child', prompt: 'work in plain dir', worktree: true },
      );
      expect(plainDelegate.ok).toBe(true);
      await tracker.waitForCompletion(plainDelegate.result!.sessionId);
      expect(plainDelegate.result?.worktreePath).toBeUndefined();
      expect(plainDelegate.result?.warning).toMatch(/not inside a git repository/i);

      // 3. Multi-repo session.restoreCheckpoint restores ALL repositories in the checkpoint's groupId
      const repoBProj = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'project.upsert', { name: 'RepoB', path: secondRepo })).result!;
      const multiSess = (await callRpc<{ id: string }>(daemon.url, ownerAuth, 'session.create', { projectId: subProj.id, title: 'MultiRepo Session' })).result!;
      const attachRes = await callRpc(daemon.url, ownerAuth, 'session.workspace.attach', {
        sessionId: multiSess.id,
        projectId: repoBProj.id,
        path: secondRepo,
      });
      expect(attachRes.ok).toBe(true);

      // Turn 1 captures pre-turn checkpoints across BOTH monoRepo and secondRepo sharing a groupId
      expect((await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: multiSess.id, content: 'multi-repo turn' })).ok).toBe(true);
      await tracker.waitForCompletion(multiSess.id);

      const multiCps = daemon.sink.listCheckpoints(multiSess.id);
      expect(multiCps.length).toBe(2);
      expect(multiCps[0]!.groupId).toBeDefined();
      expect(multiCps[0]!.groupId).toBe(multiCps[1]!.groupId);

      // Mutate files in BOTH repos after the checkpoint
      writeFileSync(join(subApp, 'index.ts'), 'export const app = "v2-mutated";\n', 'utf8');
      writeFileSync(join(secondRepo, 'lib.ts'), 'export const lib = "v2-mutated";\n', 'utf8');

      // Call session.restoreCheckpoint with ONLY the first checkpointId -> BOTH repos must restore!
      const restoreRes = await callRpc<{
        ok: boolean;
        groupId?: string;
        restoredRepos?: readonly string[];
      }>(daemon.url, ownerAuth, 'session.restoreCheckpoint', {
        sessionId: multiSess.id,
        checkpointId: multiCps[0]!.id,
      });
      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.result?.groupId).toBe(multiCps[0]!.groupId);
      expect(restoreRes.result?.restoredRepos?.length).toBe(2);
      expect(readFileSync(join(subApp, 'index.ts'), 'utf8')).toBe('export const app = "v1";\n');
      expect(readFileSync(join(secondRepo, 'lib.ts'), 'utf8')).toBe('export const lib = "v1";\n');

      // A restore is undone with what was saved before it, which takes nothing more out of the conversation
      for (const content of ['first', 'second']) {
        const turn = createTurnCompletionTracker(daemon);
        expect((await callRpc(daemon.url, ownerAuth, 'turn.send', { sessionId: multiSess.id, content })).ok).toBe(true);
        await turn.waitForCompletion(multiSess.id);
        turn.dispose();
      }
      writeFileSync(join(secondRepo, 'lib.ts'), 'export const lib = "v3";\n', 'utf8');
      const known = daemon.sink.listCheckpoints(multiSess.id);
      const restore = (checkpointId: string) => callRpc(daemon.url, ownerAuth, 'session.restoreCheckpoint', { sessionId: multiSess.id, checkpointId });
      expect(await restore(known.find((cp) => cp.turnId)!.id)).toMatchObject({ ok: true });
      const kept = daemon.sink.listMessages(multiSess.id).map((message) => message.id);
      expect(kept.length).toBeGreaterThan(0);
      expect((await restore(daemon.sink.listCheckpoints(multiSess.id).find((cp) => !known.some(({ id }) => id === cp.id))!.id)).ok).toBe(true);
      expect(readFileSync(join(secondRepo, 'lib.ts'), 'utf8')).toBe('export const lib = "v3";\n');
      expect(daemon.sink.listMessages(multiSess.id).map((message) => message.id)).toEqual(kept);
    } finally {
      tracker.dispose();
    }
  });
});
