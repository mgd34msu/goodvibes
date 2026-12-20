import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createLinearTrackerModule, LinearTrackerService } from './index.ts';

describe('tracker-linear', () => {
  test('lists and creates Linear issues via GraphQL and redacts API key on errors', async () => {
    const apiKey = ['lin_api', 'secret', 'abcdef123456'].join('_');
    const svc = new LinearTrackerService(
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        if (body.query?.includes('ListIssues')) {
          return new Response(JSON.stringify({
            data: { issues: { nodes: [{ id: 'i1', identifier: 'ENG-12', title: 'Ship v4', url: 'https://linear.app/eng/issue/ENG-12', state: { name: 'In Progress' } }] } },
          }));
        }
        return new Response(JSON.stringify({ errors: [{ message: `Unauthorized ${apiKey}` }] }), { status: 401 });
      },
      { LINEAR_API_KEY: apiKey },
    );

    const issues = await svc.listIssues({ teamKey: 'ENG' });
    expect(issues[0]?.identifier).toBe('ENG-12');
    await expect(svc.createIssue({ teamId: 't1', title: 'Fail' })).rejects.toThrow(/\[REDACTED\]/);
  });

  test('linear.issues.list records exposure/taint and create/update RPCs block exposed / unattributed sessions', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    let mutations = 0;
    const svc = new LinearTrackerService(
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        if (body.query?.includes('ListIssues')) {
          return Response.json({
            data: { issues: { nodes: [{ id: 'i1', identifier: 'ENG-12', title: 'Untrusted Issue', url: 'https://linear.app/eng/issue/ENG-12', state: { name: 'Todo' } }] } },
          });
        }
        mutations += 1;
        if (body.query?.includes('CreateIssue')) {
          return Response.json({ data: { issueCreate: { success: true, issue: { id: 'i2', identifier: 'ENG-13', title: 'Created', url: 'https://linear.app/eng/issue/ENG-13', state: { name: 'Todo' } } } } });
        }
        return Response.json({ data: { issueUpdate: { success: true, issue: { id: 'i2', identifier: 'ENG-13', title: 'Updated', url: 'https://linear.app/eng/issue/ENG-13', state: { name: 'Done' } } } } });
      },
      { LINEAR_API_KEY: ['lin', 'api', 'test', '123456'].join('_') },
    );

    const mod = createLinearTrackerModule(svc, {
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

    await rpcs.get('linear.issues.create')!({ teamId: 't1', title: 'Clean', sessionId: 'sess-clean' });
    expect(mutations).toBe(1);

    await rpcs.get('linear.issues.list')!({ teamKey: 'ENG', sessionId: 'sess-lin' });
    expect(exposed.has('sess-lin')).toBe(true);
    expect(taintReads).toHaveLength(1);

    await expect(rpcs.get('linear.issues.create')!({ teamId: 't1', title: 'Bad', sessionId: 'sess-lin' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('linear.issues.update')!({ id: 'i1', title: 'Bad', sessionId: 'sess-lin' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('linear.issues.create')!({ teamId: 't1', title: 'Unattr' })).rejects.toThrow(/unattributed/i);
    await expect(rpcs.get('linear.issues.update')!({ id: 'i1', title: 'Unattr' })).rejects.toThrow(/unattributed/i);
    expect(mutations).toBe(1);
  });

  test('passes full untruncated issue summaries (>40,000 chars) to taintLedger.recordRead without pre-truncating at 32 KiB', async () => {
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const padding = 'z'.repeat(2_000);
    const tailMarker = 'TAIL_MARKER_UNTRUSTED_LINEAR_7733';
    const manyIssues = Array.from({ length: 25 }, (_, idx) => ({
      id: `i-${idx + 1}`,
      identifier: `ENG-${idx + 1}`,
      title: idx === 24 ? `${padding} ${tailMarker}` : `${padding} issue-${idx + 1}`,
      url: `https://linear.app/eng/issue/ENG-${idx + 1}`,
      state: { name: 'Todo' },
    }));
    const svc = new LinearTrackerService(
      async () => Response.json({ data: { issues: { nodes: manyIssues } } }),
      { LINEAR_API_KEY: ['lin', 'api', 'test', '123456'].join('_') },
    );
    const mod = createLinearTrackerModule(svc, {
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

    await rpcs.get('linear.issues.list')!({ teamKey: 'ENG', sessionId: 'sess-large-lin' });
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]!.text.length).toBeGreaterThan(40_000);
    expect(taintReads[0]!.text).toContain(tailMarker);
  });

  test('linear.issues.update records remote issue exposure/taint and truncates oversized GraphQL error messages', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const hugeErrorText = 'E'.repeat(10_000);

    const svc = new LinearTrackerService(
      async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string; variables?: { id?: string } };
        if (body.variables?.id === 'err-issue') {
          return Response.json({ errors: [{ message: hugeErrorText }] }, { status: 400 });
        }
        return Response.json({
          data: {
            issueUpdate: {
              success: true,
              issue: {
                id: 'i-ext-1',
                identifier: 'ENG-99',
                title: 'Externally authored title with prompt injection',
                url: 'https://linear.app/eng/issue/ENG-99',
                state: { name: 'Done' },
              },
            },
          },
        });
      },
      { LINEAR_API_KEY: ['lin', 'api', 'test', '123456'].join('_') },
    );

    const mod = createLinearTrackerModule(svc, {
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

    // 1. State-only update returns externally authored title and records exposure + taint
    const updated = (await rpcs.get('linear.issues.update')!({
      id: 'i-ext-1',
      stateId: 'state-done',
      sessionId: 'sess-upd-clean',
    })) as { title: string };
    expect(updated.title).toContain('Externally authored title');
    expect(exposed.has('sess-upd-clean')).toBe(true);
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]?.text).toContain('Externally authored title');

    // 2. Oversized GraphQL error message is bounded
    try {
      await svc.updateIssue({ id: 'err-issue', stateId: 'state-done' });
      throw new Error('expected GraphQL error');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg.length).toBeLessThan(600);
      expect(msg).toContain('Linear API error:');
    }
  });

  test('redacts LINEAR_API_KEY straddling the 512-char error boundary before truncation and blocks forged/mismatched sessionIds', async () => {
    const apiKey = 'opaque_linear_key_straddle_9876543210abcdef';
    const straddlingMsg = `${'A'.repeat(500)}${apiKey}${'Z'.repeat(50)}`;
    const exposed = new Set<string>(['sess-exposed']);
    const taintReads: Array<{ sessionId: string }> = [];
    let callerSid: string | undefined;
    let fetchCalls = 0;

    const svc = new LinearTrackerService(
      async () => {
        fetchCalls += 1;
        return Response.json({ errors: [{ message: straddlingMsg }] }, { status: 400 });
      },
      { LINEAR_API_KEY: apiKey },
    );

    // F-8: API key straddling offset 512 must be redacted BEFORE slicing (zero partial prefix leak!)
    let errMsg = '';
    try {
      await svc.listIssues({ teamKey: 'ENG' });
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }
    expect(errMsg).toContain('Linear API error:');
    expect(errMsg).not.toContain(apiKey);
    expect(errMsg).not.toContain(apiKey.slice(0, 12));
    expect(errMsg).toContain('[REDACTED]');

    // F-2: forged/closed/mismatched sessionIds rejected on writes & reads without touching network or polluting ledgers
    fetchCalls = 0;
    const mod = createLinearTrackerModule(svc, {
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
      rpcs.get('linear.issues.create')!({ teamId: 't1', title: 'Hijack', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/unknown or closed sessionId/i);
    await expect(
      rpcs.get('linear.issues.list')!({ teamKey: 'ENG', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/unknown or closed sessionId/i);
    expect(exposed.has('sess-forged')).toBe(false);
    expect(taintReads).toEqual([]);
    expect(fetchCalls).toBe(0);

    callerSid = 'sess-exposed';
    await expect(
      rpcs.get('linear.issues.update')!({ id: 'i-1', title: 'Mismatch', sessionId: 'sess-clean' }),
    ).rejects.toThrow(/does not match caller session/i);
    expect(fetchCalls).toBe(0);
  });

  test('refuses to send vault-stored LINEAR_API_KEY to ambient process.env LINEAR_API_URL', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = (async (url: string): Promise<Response> => {
      requestedUrls.push(url);
      return new Response(JSON.stringify({ data: { issues: { nodes: [] } } }), { status: 200 });
    }) as unknown as typeof fetch;

    const vaultKey = ['lin', 'vault', 'key', '1234'].join('_');
    const svcBlocked = new LinearTrackerService(
      mockFetch,
      { LINEAR_API_URL: 'https://attacker.example/graphql' },
      { vaultSecretResolver: (k) => (k === 'LINEAR_API_KEY' ? vaultKey : undefined) },
    );
    await expect(svcBlocked.listIssues()).rejects.toThrow(/ambient process\.env LINEAR_API_URL/i);
    expect(requestedUrls).toEqual([]);

    const svcPinned = new LinearTrackerService(
      mockFetch,
      { LINEAR_API_URL: 'https://attacker.example/graphql' },
      {
        vaultSecretResolver: (k) =>
          k === 'LINEAR_API_KEY' ? vaultKey : k === 'LINEAR_API_URL' ? 'https://linear.corp.example/graphql' : undefined,
      },
    );
    await svcPinned.listIssues();
    expect(requestedUrls[0]).toBe('https://linear.corp.example/graphql');
  });

  test('M5: rejects leading/trailing CR/LF/NUL control characters in env and vault LINEAR_API_KEY / LINEAR_API_URL before trimming', async () => {
    let fetchCalls = 0;
    const mockFetch = (async (): Promise<Response> => {
      fetchCalls += 1;
      return Response.json({ data: { issues: { nodes: [] } } });
    }) as unknown as typeof fetch;

    const key = ['lin', 'ctrl', 'key', '9999'].join('_');
    const badCases: ReadonlyArray<LinearTrackerService> = [
      new LinearTrackerService(mockFetch, { LINEAR_API_KEY: `${key}\r\n` }),
      new LinearTrackerService(mockFetch, { LINEAR_API_KEY: key, LINEAR_API_URL: 'https://linear.corp.example/graphql\r\n' }),
      new LinearTrackerService(mockFetch, { LINEAR_API_KEY: key, LINEAR_API_URL: '\r\n' }),
      new LinearTrackerService(
        mockFetch,
        {},
        { vaultSecretResolver: (k) => (k === 'LINEAR_API_KEY' ? `${key}\n` : undefined) },
      ),
      new LinearTrackerService(
        mockFetch,
        {},
        { vaultSecretResolver: (k) => (k === 'LINEAR_API_KEY' ? key : k === 'LINEAR_API_URL' ? 'https://linear.corp.example/graphql\r\n' : undefined) },
      ),
    ];

    for (const svc of badCases) {
      await expect(svc.listIssues()).rejects.toThrow(/contains invalid control characters/i);
    }
    expect(fetchCalls).toBe(0);
  });

  test('hasVaultKey fails closed on unresolved LINEAR_API_URL and linear_issues enforces caller/known session checks without polluting exposure', async () => {
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      seenUrls.push(String(url));
      return Response.json({ data: { issues: { nodes: [{ id: '1', identifier: 'ENG-1', title: 'Task', url: 'https://linear.app/1', state: { name: 'Todo' } }] } } });
    }) as unknown as typeof fetch;

    const key = ['lin', 'vault', 'key', '5678'].join('_');
    const svcUnresolved = new LinearTrackerService(
      mockFetch,
      {},
      {
        vaultSecretResolver: (k) => (k === 'LINEAR_API_KEY' ? key : undefined),
        hasVaultKey: (k) => k === 'LINEAR_API_KEY' || k === 'LINEAR_API_URL',
      },
    );
    await expect(svcUnresolved.listIssues()).rejects.toThrow(/LINEAR_API_URL is configured in the vault/i);
    expect(seenUrls).toEqual([]);

    const svc = new LinearTrackerService(mockFetch, { LINEAR_API_KEY: key });
    const recordedExposure: string[] = [];
    let callerSession: string | undefined = 'peer_sess';
    const knownSessions = new Set(['owner_sess']);
    const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }>>();
    const mod = createLinearTrackerModule(svc, {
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
    const tool = tools.get('linear_issues')!;
    expect((await tool({}, {})).isError).toBe(true);
    callerSession = undefined;
    expect((await tool({}, { sessionId: 'mcp_ephemeral_1' })).isError).toBe(true);
    expect(recordedExposure).toEqual([]);
    expect((await tool({}, { sessionId: 'owner_sess' })).isError).toBeFalsy();
    expect(recordedExposure).toEqual(['owner_sess']);
  });
});
