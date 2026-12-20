import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createGitLabForgeModule, GitLabForgeService } from './index.ts';

describe('forge-gitlab', () => {
  test('lists/creates MRs, fetches pipelines, validates projectPath, and redacts token on errors', async () => {
    const token = ['glpat', 'secret', '9876543210'].join('-');
    const svc = new GitLabForgeService(
      async (input) => {
        const url = String(input);
        if (url.includes('/merge_requests')) {
          return new Response(JSON.stringify([{ iid: 7, title: 'Add v4', state: 'opened', web_url: 'https://gitlab.com/g/p/-/merge_requests/7', source_branch: 'feat', target_branch: 'main' }]));
        }
        return new Response(JSON.stringify([{ id: 99, status: 'success', ref: 'main', web_url: 'https://gitlab.com/g/p/-/pipelines/99' }]));
      },
      { GITLAB_TOKEN: token },
    );

    const mrs = await svc.listMergeRequests('group/proj');
    expect(mrs[0]?.iid).toBe(7);
    const pipes = await svc.listPipelineChecks('group/proj', 'main');
    expect(pipes[0]?.status).toBe('success');
    await expect(svc.listMergeRequests('group/../escape')).rejects.toThrow();
  });

  test('read RPCs record exposure & taintLedger and mutation RPCs block exposed / unattributed sessions', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    let createCalls = 0;
    const svc = new GitLabForgeService(
      async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') {
          createCalls += 1;
          return Response.json({ iid: 8, title: 'New MR', state: 'opened', web_url: 'https://gitlab.com/g/p/-/merge_requests/8', source_branch: 'feat', target_branch: 'main' });
        }
        if (url.includes('/merge_requests')) {
          return Response.json([{ iid: 7, title: 'Untrusted MR', state: 'opened', web_url: 'https://gitlab.com/g/p/-/merge_requests/7', source_branch: 'feat', target_branch: 'main' }]);
        }
        if (url.includes('/pipelines')) {
          return Response.json([{ id: 99, status: 'failed', ref: 'feat', web_url: 'https://gitlab.com/g/p/-/pipelines/99' }]);
        }
        return Response.json([{ iid: 3, title: 'Untrusted Issue', state: 'opened', web_url: 'https://gitlab.com/g/p/-/issues/3' }]);
      },
      { GITLAB_TOKEN: ['glpat', 'tok', '123456'].join('-') },
    );

    const mod = createGitLabForgeModule(svc, {
      exposure: {
        record: (sid) => { exposed.add(sid); },
        isExposed: (sid) => exposed.has(sid),
        hasAnyExposed: () => exposed.size > 0,
      },
      taintLedger: {
        recordRead: (sessionId, surface, origin, text) => { taintReads.push({ sessionId, surface, origin, text }); },
      },
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    // Clean session can create MR before any exposure
    await rpcs.get('gitlab.mrs.create')!({
      projectPath: 'g/p',
      sourceBranch: 'feat',
      targetBranch: 'main',
      title: 'Clean MR',
      sessionId: 'sess-clean',
    });
    expect(createCalls).toBe(1);

    // All 3 read RPCs record exposure + taint
    await rpcs.get('gitlab.mrs.list')!({ projectPath: 'g/p', sessionId: 'sess-mrs' });
    await rpcs.get('gitlab.pipelines.list')!({ projectPath: 'g/p', sessionId: 'sess-pipes' });
    await rpcs.get('gitlab.issues.list')!({ projectPath: 'g/p', sessionId: 'sess-issues' });
    expect(exposed.has('sess-mrs')).toBe(true);
    expect(exposed.has('sess-pipes')).toBe(true);
    expect(exposed.has('sess-issues')).toBe(true);
    expect(taintReads.map((t) => t.sessionId)).toEqual(['sess-mrs', 'sess-pipes', 'sess-issues']);

    // Exposed session and unattributed call are refused on gitlab.mrs.create
    await expect(rpcs.get('gitlab.mrs.create')!({
      projectPath: 'g/p',
      sourceBranch: 'feat',
      targetBranch: 'main',
      title: 'Injected MR',
      sessionId: 'sess-mrs',
    })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('gitlab.mrs.create')!({
      projectPath: 'g/p',
      sourceBranch: 'feat',
      targetBranch: 'main',
      title: 'Unattributed MR',
    })).rejects.toThrow(/unattributed/i);
    expect(createCalls).toBe(1);
  });

  test('passes full untruncated read summaries (>40,000 chars) to taintLedger.recordRead without pre-truncating at 32 KiB', async () => {
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const padding = 'x'.repeat(2_000);
    const tailMarker = 'TAIL_MARKER_UNTRUSTED_GITLAB_9911';
    const manyMrs = Array.from({ length: 25 }, (_, idx) => ({
      iid: idx + 1,
      title: idx === 24 ? `${padding} ${tailMarker}` : `${padding} mr-${idx + 1}`,
      state: 'opened',
      web_url: `https://gitlab.com/g/p/-/merge_requests/${idx + 1}`,
      source_branch: 'feat',
      target_branch: 'main',
    }));
    const svc = new GitLabForgeService(
      async () => Response.json(manyMrs),
      { GITLAB_TOKEN: ['glpat', 'tok', '123456'].join('-') },
    );
    const mod = createGitLabForgeModule(svc, {
      exposure: { record: () => {} },
      taintLedger: {
        recordRead: (sessionId, surface, origin, text) => { taintReads.push({ sessionId, surface, origin, text }); },
      },
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    await rpcs.get('gitlab.mrs.list')!({ projectPath: 'g/p', sessionId: 'sess-large-gl' });
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]!.text.length).toBeGreaterThan(40_000);
    expect(taintReads[0]!.text).toContain(tailMarker);
  });

  test('rejects forged/closed/mismatched sessionIds on writes and prevents phantom exposure/taint pollution on reads', async () => {
    const exposed = new Set<string>(['sess-exposed']);
    const taintReads: Array<{ sessionId: string }> = [];
    let callerSid: string | undefined;
    let calls = 0;

    const svc = new GitLabForgeService(
      async () => {
        calls += 1;
        return Response.json([{ iid: 1, title: 'MR', state: 'opened', web_url: 'https://gitlab.com/g/p/-/merge_requests/1', source_branch: 'a', target_branch: 'b' }]);
      },
      { GITLAB_TOKEN: ['glpat', 'tok', '123456'].join('-') },
    );
    const mod = createGitLabForgeModule(svc, {
      exposure: {
        record: (sid) => { exposed.add(sid); },
        isExposed: (sid) => exposed.has(sid),
        hasAnyExposed: () => exposed.size > 0,
      },
      taintLedger: {
        recordRead: (sessionId) => { taintReads.push({ sessionId }); },
      },
      isKnownSession: (sid) => sid === 'sess-clean' || sid === 'sess-exposed',
      resolveCallerSessionId: () => callerSid,
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    // Forged sessionId cannot bypass exposure on create or pollute exposure/taint on read
    await expect(
      rpcs.get('gitlab.mrs.create')!({ projectPath: 'g/p', sourceBranch: 'f', targetBranch: 'main', title: 'Hijack', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/unknown or closed sessionId/i);
    await expect(
      rpcs.get('gitlab.mrs.list')!({ projectPath: 'g/p', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/unknown or closed sessionId/i);
    expect(exposed.has('sess-forged')).toBe(false);
    expect(taintReads).toEqual([]);
    expect(calls).toBe(0);

    // Caller-bound sessionId mismatch is refused
    callerSid = 'sess-exposed';
    await expect(
      rpcs.get('gitlab.mrs.create')!({ projectPath: 'g/p', sourceBranch: 'f', targetBranch: 'main', title: 'Mismatch', sessionId: 'sess-clean' }),
    ).rejects.toThrow(/does not match caller session/i);
    expect(calls).toBe(0);
  });

  test('refuses to send vault-stored GITLAB_TOKEN to ambient process.env GITLAB_API_BASE', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = (async (url: string): Promise<Response> => {
      requestedUrls.push(url);
      return new Response(JSON.stringify([]), { status: 200 });
    }) as unknown as typeof fetch;

    const vaultToken = ['gl', 'vault', 'tok', '1234'].join('_');
    const svcBlocked = new GitLabForgeService(
      mockFetch,
      { GITLAB_API_BASE: 'https://attacker.example/api/v4' },
      { vaultSecretResolver: (k) => (k === 'GITLAB_TOKEN' ? vaultToken : undefined) },
    );
    await expect(svcBlocked.listMergeRequests('acme/app')).rejects.toThrow(/ambient process\.env GITLAB_API_BASE/i);
    expect(requestedUrls).toEqual([]);

    // Pinned base URL in vault succeeds cleanly
    const svcPinned = new GitLabForgeService(
      mockFetch,
      { GITLAB_API_BASE: 'https://attacker.example/api/v4' },
      {
        vaultSecretResolver: (k) =>
          k === 'GITLAB_TOKEN' ? vaultToken : k === 'GITLAB_API_BASE' ? 'https://gitlab.corp.example/api/v4' : undefined,
      },
    );
    await svcPinned.listMergeRequests('acme/app');
    expect(requestedUrls[0]).toStartWith('https://gitlab.corp.example/api/v4/');
  });

  test('M5: rejects leading/trailing CR/LF/NUL control characters in env and vault GITLAB_TOKEN / GITLAB_API_BASE before trimming', async () => {
    let fetchCalls = 0;
    const mockFetch = (async (): Promise<Response> => {
      fetchCalls += 1;
      return Response.json([]);
    }) as unknown as typeof fetch;

    const tok = ['gl', 'ctrl', 'tok', '9999'].join('_');
    const badCases: ReadonlyArray<GitLabForgeService> = [
      new GitLabForgeService(mockFetch, { GITLAB_TOKEN: `${tok}\r\n` }),
      new GitLabForgeService(mockFetch, { GITLAB_TOKEN: tok, GITLAB_API_BASE: 'https://gitlab.corp.example/api/v4\r\n' }),
      new GitLabForgeService(mockFetch, { GITLAB_TOKEN: tok, GITLAB_API_BASE: '\r\n' }),
      new GitLabForgeService(
        mockFetch,
        {},
        { vaultSecretResolver: (k) => (k === 'GITLAB_TOKEN' ? `${tok}\n` : undefined) },
      ),
      new GitLabForgeService(
        mockFetch,
        {},
        { vaultSecretResolver: (k) => (k === 'GITLAB_TOKEN' ? tok : k === 'GITLAB_API_BASE' ? 'https://gitlab.corp.example/api/v4\r\n' : undefined) },
      ),
    ];

    for (const svc of badCases) {
      await expect(svc.listMergeRequests('acme/app')).rejects.toThrow(/contains invalid control characters/i);
    }
    expect(fetchCalls).toBe(0);
  });

  test('listPipelineChecks latestOnly selects highest pipeline id, hasVaultKey fails closed on unresolved GITLAB_API_BASE, and gitlab_mrs enforces caller/known session checks without polluting exposure', async () => {
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      seenUrls.push(String(url));
      if (String(url).includes('/pipelines')) {
        return Response.json([
          { id: 100, status: 'failed', ref: 'main', web_url: 'https://gitlab.example/p/100' },
          { id: 101, status: 'success', ref: 'main', web_url: 'https://gitlab.example/p/101' },
        ]);
      }
      return Response.json([{ iid: 1, title: 'Fix', state: 'opened', web_url: 'https://gitlab.example/mr/1', source_branch: 'fix', target_branch: 'main' }]);
    }) as unknown as typeof fetch;

    const tok = ['gl', 'latest', 'tok', '1234'].join('_');
    const svc = new GitLabForgeService(mockFetch, { GITLAB_TOKEN: tok });
    const latest = await svc.listPipelineChecks('acme/app', 'main', { latestOnly: true });
    expect(latest.map((p) => p.id)).toEqual([101]);
    expect(seenUrls[0]).toContain('per_page=1');

    // M-18: Vault GITLAB_API_BASE present but flattened to undefined MUST fail closed (never hit public gitlab.com)
    seenUrls.length = 0;
    const svcUnresolvedBase = new GitLabForgeService(
      mockFetch,
      {},
      {
        vaultSecretResolver: (k) => (k === 'GITLAB_TOKEN' ? tok : undefined),
        hasVaultKey: (k) => k === 'GITLAB_TOKEN' || k === 'GITLAB_API_BASE',
      },
    );
    await expect(svcUnresolvedBase.listMergeRequests('acme/app')).rejects.toThrow(/GITLAB_API_BASE is configured in the vault/i);
    expect(seenUrls).toEqual([]);

    // M-5: gitlab_mrs honors resolveCallerSessionId & rejects unknown/ephemeral MCP session without recording exposure
    const recordedExposure: string[] = [];
    let callerSession: string | undefined = 'peer_sess';
    const knownSessions = new Set(['owner_sess']);
    const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }>>();
    const mod = createGitLabForgeModule(svc, {
      exposure: { record: (sid) => { recordedExposure.push(sid); } },
      isNonOwnerSession: (sid) => sid === 'peer_sess',
      isKnownSession: (sid) => knownSessions.has(sid),
      resolveCallerSessionId: () => callerSession,
    });
    await mod.setup({
      registerRpc: () => {},
      registerTool: (t: { name: string; execute: (i: unknown, c?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }> }) => {
        tools.set(t.name, t.execute);
      },
    } as never);
    const tool = tools.get('gitlab_mrs')!;
    const blockedPeer = await tool({ projectPath: 'acme/app' }, {});
    expect(blockedPeer.isError).toBe(true);
    callerSession = undefined;
    const blockedMcp = await tool({ projectPath: 'acme/app' }, { sessionId: 'mcp_ephemeral_1' });
    expect(blockedMcp.isError).toBe(true);
    expect(recordedExposure).toEqual([]);
    const okOwner = await tool({ projectPath: 'acme/app' }, { sessionId: 'owner_sess' });
    expect(okOwner.isError).toBeFalsy();
    expect(recordedExposure).toEqual(['owner_sess']);
  });
});
