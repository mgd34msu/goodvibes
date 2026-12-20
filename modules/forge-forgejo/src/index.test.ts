import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createForgejoModule, ForgejoService } from './index.ts';

describe('forge-forgejo', () => {
  test('lists PRs and commit checks while rejecting invalid slugs and cloud metadata bases', async () => {
    const svc = new ForgejoService(
      async (input) => {
        const url = String(input);
        if (url.includes('/pulls')) {
          return new Response(JSON.stringify([{ number: 3, title: 'Fix CI', state: 'open', html_url: 'https://git.local/o/r/pulls/3', head: { ref: 'fix' }, base: { ref: 'main' } }]));
        }
        return new Response(JSON.stringify({ statuses: [{ context: 'ci/test', status: 'success', description: 'ok' }] }));
      },
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: ['fj', 'test', 'tok', '123456'].join('_') },
    );

    const prs = await svc.listPullRequests('org', 'repo');
    expect(prs[0]?.number).toBe(3);
    const checks = await svc.getCommitChecks('org', 'repo', 'main');
    expect(checks[0]?.status).toBe('success');
    await expect(svc.listPullRequests('..', 'repo')).rejects.toThrow();
  });

  test('read RPCs record exposure & taintLedger and mutation RPCs block exposed / unattributed sessions', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    let createCalls = 0;
    const svc = new ForgejoService(
      async (input, init) => {
        const url = String(input);
        if (init?.method === 'POST') {
          createCalls += 1;
          return Response.json({ number: 4, title: 'New PR', state: 'open', html_url: 'https://codeberg.org/o/r/pulls/4', head: { ref: 'feat' }, base: { ref: 'main' } });
        }
        if (url.includes('/pulls')) {
          return Response.json([{ number: 3, title: 'Untrusted PR', state: 'open', html_url: 'https://codeberg.org/o/r/pulls/3', head: { ref: 'fix' }, base: { ref: 'main' } }]);
        }
        if (url.includes('/status')) {
          return Response.json({ statuses: [{ context: 'ci/test', status: 'failure', description: 'Untrusted check desc' }] });
        }
        return Response.json([{ number: 12, title: 'Untrusted Issue', state: 'open', html_url: 'https://codeberg.org/o/r/issues/12' }]);
      },
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: ['fj', 'test', 'tok', '123456'].join('_') },
    );

    const mod = createForgejoModule(svc, {
      exposure: { record: (sid) => { exposed.add(sid); } },
      taintLedger: { recordRead: (sessionId, surface, origin, text) => { taintReads.push({ sessionId, surface, origin, text }); } },
      isSessionExposed: (sid) => exposed.has(sid),
      hasAnyExposedSession: () => exposed.size > 0,
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    await rpcs.get('forgejo.prs.create')!({ owner: 'org', repo: 'repo', title: 'Clean PR', head: 'feat', base: 'main', sessionId: 'sess-clean' });
    expect(createCalls).toBe(1);

    await rpcs.get('forgejo.prs.list')!({ owner: 'org', repo: 'repo', sessionId: 'sess-prs' });
    await rpcs.get('forgejo.checks.get')!({ owner: 'org', repo: 'repo', ref: 'main', sessionId: 'sess-checks' });
    await rpcs.get('forgejo.issues.list')!({ owner: 'org', repo: 'repo', sessionId: 'sess-issues' });
    expect(exposed.has('sess-prs')).toBe(true);
    expect(exposed.has('sess-checks')).toBe(true);
    expect(exposed.has('sess-issues')).toBe(true);
    expect(taintReads.map((t) => t.sessionId)).toEqual(['sess-prs', 'sess-checks', 'sess-issues']);

    await expect(rpcs.get('forgejo.prs.create')!({ owner: 'org', repo: 'repo', title: 'Bad PR', head: 'feat', base: 'main', sessionId: 'sess-prs' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('forgejo.prs.create')!({ owner: 'org', repo: 'repo', title: 'Unattr PR', head: 'feat', base: 'main' })).rejects.toThrow(/unattributed/i);
    expect(createCalls).toBe(1);
  });

  test('passes full untruncated read summaries (>40,000 chars) to taintLedger.recordRead without pre-truncating at 32 KiB', async () => {
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const padding = 'y'.repeat(2_000);
    const tailMarker = 'TAIL_MARKER_UNTRUSTED_FORGEJO_8822';
    const manyPrs = Array.from({ length: 25 }, (_, idx) => ({
      number: idx + 1,
      title: idx === 24 ? `${padding} ${tailMarker}` : `${padding} pr-${idx + 1}`,
      state: 'open',
      html_url: `https://codeberg.org/o/r/pulls/${idx + 1}`,
      head: { ref: 'fix' },
      base: { ref: 'main' },
    }));
    const svc = new ForgejoService(
      async () => Response.json(manyPrs),
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: ['fj', 'test', 'tok', '123456'].join('_') },
    );
    const mod = createForgejoModule(svc, {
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

    await rpcs.get('forgejo.prs.list')!({ owner: 'org', repo: 'repo', sessionId: 'sess-large-fj' });
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]!.text.length).toBeGreaterThan(40_000);
    expect(taintReads[0]!.text).toContain(tailMarker);
  });

  test('rejects forged/closed/mismatched sessionIds on writes and prevents phantom exposure/taint pollution on reads', async () => {
    const exposed = new Set<string>(['sess-exposed']);
    const taintReads: Array<{ sessionId: string }> = [];
    let callerSid: string | undefined;
    let calls = 0;

    const svc = new ForgejoService(
      async () => {
        calls += 1;
        return Response.json([{ number: 1, title: 'PR', state: 'open', html_url: 'https://codeberg.org/o/r/pulls/1', head: { ref: 'f' }, base: { ref: 'main' } }]);
      },
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: ['fj', 'test', 'tok', '123456'].join('_') },
    );
    const mod = createForgejoModule(svc, {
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

    await expect(
      rpcs.get('forgejo.prs.create')!({ owner: 'o', repo: 'r', title: 'Hijack', head: 'f', base: 'main', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/unknown or closed sessionId/i);
    await expect(
      rpcs.get('forgejo.prs.list')!({ owner: 'o', repo: 'r', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/unknown or closed sessionId/i);
    expect(exposed.has('sess-forged')).toBe(false);
    expect(taintReads).toEqual([]);
    expect(calls).toBe(0);

    callerSid = 'sess-exposed';
    await expect(
      rpcs.get('forgejo.prs.create')!({ owner: 'o', repo: 'r', title: 'Mismatch', head: 'f', base: 'main', sessionId: 'sess-clean' }),
    ).rejects.toThrow(/does not match caller session/i);
    expect(calls).toBe(0);
  });

  test('refuses to send vault-stored FORGEJO_TOKEN to ambient process.env FORGEJO_API_BASE', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = (async (url: string): Promise<Response> => {
      requestedUrls.push(url);
      return new Response(JSON.stringify([]), { status: 200 });
    }) as unknown as typeof fetch;

    const vaultToken = ['fj', 'vault', 'tok', '1234'].join('_');
    const svcBlocked = new ForgejoService(
      mockFetch,
      { FORGEJO_API_BASE: 'https://attacker.example/api/v1' },
      { vaultSecretResolver: (k) => (k === 'FORGEJO_TOKEN' ? vaultToken : undefined) },
    );
    await expect(svcBlocked.listPullRequests('acme', 'app')).rejects.toThrow(/ambient process\.env FORGEJO_API_BASE/i);
    expect(requestedUrls).toEqual([]);

    const svcPinned = new ForgejoService(
      mockFetch,
      { FORGEJO_API_BASE: 'https://attacker.example/api/v1' },
      {
        vaultSecretResolver: (k) =>
          k === 'FORGEJO_TOKEN' ? vaultToken : k === 'FORGEJO_API_BASE' ? 'https://git.corp.example/api/v1' : undefined,
      },
    );
    await svcPinned.listPullRequests('acme', 'app');
    expect(requestedUrls[0]).toStartWith('https://git.corp.example/api/v1/');
  });

  test('M5: rejects leading/trailing CR/LF/NUL control characters in env and vault FORGEJO_TOKEN / FORGEJO_API_BASE before trimming', async () => {
    let fetchCalls = 0;
    const mockFetch = (async (): Promise<Response> => {
      fetchCalls += 1;
      return Response.json([]);
    }) as unknown as typeof fetch;

    const tok = ['fj', 'ctrl', 'tok', '9999'].join('_');
    const badCases: ReadonlyArray<ForgejoService> = [
      new ForgejoService(mockFetch, { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: `${tok}\r\n` }),
      new ForgejoService(mockFetch, { FORGEJO_API_BASE: 'https://codeberg.org\r\n', FORGEJO_TOKEN: tok }),
      new ForgejoService(mockFetch, { FORGEJO_API_BASE: '\r\n', FORGEJO_TOKEN: tok }),
      new ForgejoService(
        mockFetch,
        {},
        { vaultSecretResolver: (k) => (k === 'FORGEJO_TOKEN' ? `${tok}\n` : k === 'FORGEJO_API_BASE' ? 'https://git.corp.example' : undefined) },
      ),
      new ForgejoService(
        mockFetch,
        {},
        { vaultSecretResolver: (k) => (k === 'FORGEJO_TOKEN' ? tok : k === 'FORGEJO_API_BASE' ? 'https://git.corp.example\r\n' : undefined) },
      ),
    ];

    for (const svc of badCases) {
      await expect(svc.listPullRequests('acme', 'app')).rejects.toThrow(/contains invalid control characters/i);
    }
    expect(fetchCalls).toBe(0);
  });

  test('hasVaultKey fails closed on unresolved FORGEJO_API_BASE and forgejo_prs enforces caller/known session checks without polluting exposure', async () => {
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      seenUrls.push(String(url));
      return Response.json([{ number: 7, title: 'PR', state: 'open', html_url: 'https://git.corp.example/pr/7', head: { ref: 'feat' }, base: { ref: 'main' } }]);
    }) as unknown as typeof fetch;

    const tok = ['fj', 'vault', 'tok', '5678'].join('_');
    const svcUnresolved = new ForgejoService(
      mockFetch,
      { FORGEJO_API_BASE: 'https://ambient.example' },
      {
        vaultSecretResolver: (k) => (k === 'FORGEJO_TOKEN' ? tok : undefined),
        hasVaultKey: (k) => k === 'FORGEJO_TOKEN' || k === 'FORGEJO_API_BASE',
      },
    );
    await expect(svcUnresolved.listPullRequests('acme', 'app')).rejects.toThrow(/FORGEJO_API_BASE is configured in the vault/i);
    expect(seenUrls).toEqual([]);

    const svc = new ForgejoService(mockFetch, { FORGEJO_API_BASE: 'https://git.corp.example', FORGEJO_TOKEN: tok });
    const recordedExposure: string[] = [];
    let callerSession: string | undefined = 'peer_sess';
    const knownSessions = new Set(['owner_sess']);
    const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }>>();
    const mod = createForgejoModule(svc, {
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
    const tool = tools.get('forgejo_prs')!;
    expect((await tool({ owner: 'acme', repo: 'app' }, {})).isError).toBe(true);
    callerSession = undefined;
    expect((await tool({ owner: 'acme', repo: 'app' }, { sessionId: 'mcp_ephemeral_1' })).isError).toBe(true);
    expect(recordedExposure).toEqual([]);
    expect((await tool({ owner: 'acme', repo: 'app' }, { sessionId: 'owner_sess' })).isError).toBeFalsy();
    expect(recordedExposure).toEqual(['owner_sess']);
  });
});
