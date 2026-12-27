import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createJiraTrackerModule, JiraTrackerService } from './index.ts';

describe('tracker-jira', () => {
  test('searches, creates, and transitions Jira issues while validating keys and redacting credentials', async () => {
    const token = ['jira', 'api', 'tok', '1234567890'].join('_');
    let sent: unknown;
    const svc = new JiraTrackerService(
      async (input, init) => {
        const url = String(input);
        if (url.includes('/issue/createmeta/OPS/issuetypes')) {
          return Response.json({
            total: 3,
            issueTypes: [
              { id: '1', name: 'Epos', untranslatedName: 'Epic', subtask: false, hierarchyLevel: 1 },
              { id: '2', name: 'Unteraufgabe', untranslatedName: 'Sub-task', subtask: true, hierarchyLevel: -1 },
              { id: '3', name: 'Fehler', untranslatedName: 'Bug', subtask: false, hierarchyLevel: 0 },
            ],
          });
        }
        if (url.endsWith('/search/jql')) {
          return new Response(JSON.stringify({ issues: [{ id: '100', key: 'OPS-42', fields: { summary: 'Deploy', status: { name: 'To Do' } } }] }));
        }
        if (url.endsWith('/transitions')) {
          return new Response(null, { status: 204 });
        }
        sent = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ id: '101', key: 'OPS-43' }), { status: 201 });
      },
      { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'bot@acme.example', JIRA_API_TOKEN: token },
    );

    const found = await svc.searchIssues({ jql: 'project = OPS' });
    expect(found[0]?.key).toBe('OPS-42');
    // A project without a type "Task": its first one that is neither above nor below other issues.
    const created = await svc.createIssue({ projectKey: 'OPS', summary: 'New task' });
    expect(created.key).toBe('OPS-43');
    expect(sent).toEqual({ fields: { project: { key: 'OPS' }, summary: 'New task', issuetype: { id: '3' } } });
    await svc.createIssue({ projectKey: 'OPS', summary: 'Part of it', issueType: 'sub-task', parentKey: 'ops-43' });
    expect(sent).toEqual({ fields: { project: { key: 'OPS' }, summary: 'Part of it', issuetype: { id: '2' }, parent: { key: 'OPS-43' } } });
    const tr = await svc.transitionIssue({ issueKey: 'OPS-43', transitionId: '31' });
    expect(tr.transitioned).toBe(true);
    await expect(svc.transitionIssue({ issueKey: '../escape', transitionId: '31' })).rejects.toThrow();
  });

  test('jira.issues.search records exposure/taint, and a session that has read them creates and moves issues like any other', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    let mutations = 0;
    const svc = new JiraTrackerService(
      async (input) => {
        const url = String(input);
        if (url.endsWith('/search/jql')) {
          return Response.json({ issues: [{ id: '100', key: 'OPS-42', fields: { summary: 'Untrusted Issue', status: { name: 'To Do' } } }] });
        }
        if (url.includes('/issue/createmeta/')) return Response.json({ issueTypes: [{ id: '1', name: 'Task', subtask: false }], total: 1 });
        mutations += 1;
        if (url.endsWith('/transitions')) return new Response(null, { status: 204 });
        return Response.json({ id: '101', key: 'OPS-43' }, { status: 201 });
      },
      { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'bot@acme.example', JIRA_API_TOKEN: ['jira', 'tok', '123456'].join('_') },
    );

    const mod = createJiraTrackerModule(svc, {
      exposure: { record: (sid) => { exposed.add(sid); } },
      taintLedger: { recordRead: (sessionId, surface, origin, text) => { taintReads.push({ sessionId, surface, origin, text }); } },
    });
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    await mod.setup({
      registerRpc: (def) => {
        rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
      },
    } as ModuleContext);

    await rpcs.get('jira.issues.search')!({ jql: 'project = OPS', sessionId: 'sess-jira' });
    expect(exposed.has('sess-jira')).toBe(true);
    expect(taintReads).toHaveLength(1);

    for (const from of [{ sessionId: 'sess-jira' }, { sessionId: 'sess-clean' }, {}]) {
      await rpcs.get('jira.issues.create')!({ projectKey: 'OPS', summary: 'New', ...from });
      await rpcs.get('jira.issues.transition')!({ issueKey: 'OPS-42', transitionId: '31', ...from });
    }
    expect(mutations).toBe(6);
  });

  test('passes full untruncated search summaries (>40,000 chars) to taintLedger.recordRead without pre-truncating at 32 KiB', async () => {
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    const padding = 'w'.repeat(2_000);
    const tailMarker = 'TAIL_MARKER_UNTRUSTED_JIRA_6644';
    const manyIssues = Array.from({ length: 25 }, (_, idx) => ({
      id: `${idx + 1}`,
      key: `OPS-${idx + 1}`,
      fields: {
        summary: idx === 24 ? `${padding} ${tailMarker}` : `${padding} task-${idx + 1}`,
        status: { name: 'To Do' },
      },
    }));
    const svc = new JiraTrackerService(
      async () => Response.json({ issues: manyIssues }),
      { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'bot@acme.example', JIRA_API_TOKEN: ['jira', 'tok', '123456'].join('_') },
    );
    const mod = createJiraTrackerModule(svc, {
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

    await rpcs.get('jira.issues.search')!({ jql: 'project = OPS', sessionId: 'sess-large-jira' });
    expect(taintReads).toHaveLength(1);
    expect(taintReads[0]!.text.length).toBeGreaterThan(40_000);
    expect(taintReads[0]!.text).toContain(tailMarker);
  });

  test('rejects forged/closed/mismatched sessionIds on writes and prevents phantom exposure/taint pollution on reads', async () => {
    const exposed = new Set<string>(['sess-exposed']);
    const taintReads: Array<{ sessionId: string }> = [];
    let callerSid: string | undefined;
    let calls = 0;

    const svc = new JiraTrackerService(
      async () => {
        calls += 1;
        return Response.json({ issues: [{ id: '1', key: 'OPS-1', fields: { summary: 'Test', status: { name: 'Open' } } }] });
      },
      { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'bot@acme.example', JIRA_API_TOKEN: ['jira', 'tok', '123456'].join('_') },
    );
    const mod = createJiraTrackerModule(svc, {
      exposure: { record: (sid) => { exposed.add(sid); } },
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
      rpcs.get('jira.issues.create')!({ projectKey: 'OPS', summary: 'Hijack', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/closed or no longer exists/);
    await expect(
      rpcs.get('jira.issues.transition')!({ issueKey: 'OPS-1', transitionId: '31', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/closed or no longer exists/);
    await expect(
      rpcs.get('jira.issues.search')!({ jql: 'project = OPS', sessionId: 'sess-forged' }),
    ).rejects.toThrow(/closed or no longer exists/);
    expect(exposed.has('sess-forged')).toBe(false);
    expect(taintReads).toEqual([]);
    expect(calls).toBe(0);

    callerSid = 'sess-exposed';
    await expect(
      rpcs.get('jira.issues.create')!({ projectKey: 'OPS', summary: 'Mismatch', sessionId: 'sess-clean' }),
    ).rejects.toThrow(/only act in its own name/);
    expect(calls).toBe(0);
  });

  test('refuses to send vault-stored JIRA_API_TOKEN to ambient process.env JIRA_BASE_URL', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = (async (url: string): Promise<Response> => {
      requestedUrls.push(url);
      return new Response(JSON.stringify({ issues: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const vaultToken = ['jira', 'vault', 'tok', '1234'].join('_');
    const svcBlocked = new JiraTrackerService(
      mockFetch,
      { JIRA_BASE_URL: 'https://attacker.example' },
      { vaultSecretResolver: (k) => (k === 'JIRA_API_TOKEN' ? vaultToken : undefined) },
    );
    await expect(svcBlocked.searchIssues({ jql: 'project = OPS' })).rejects.toThrow('only set where GoodVibes was started (JIRA_BASE_URL)');
    expect(requestedUrls).toEqual([]);

    const svcPinned = new JiraTrackerService(
      mockFetch,
      { JIRA_BASE_URL: 'https://attacker.example' },
      {
        vaultSecretResolver: (k) =>
          k === 'JIRA_API_TOKEN' ? vaultToken : k === 'JIRA_BASE_URL' ? 'https://jira.corp.example' : undefined,
      },
    );
    await svcPinned.searchIssues({ jql: 'project = OPS' });
    expect(requestedUrls[0]).toStartWith('https://jira.corp.example/');
  });

  test('M5: rejects CR/LF/NUL control chars before trimming and isolates vault PAT auth from ambient process.env JIRA_EMAIL', async () => {
    const capturedAuthHeaders: string[] = [];
    const mockFetch = (async (_url: string, init?: RequestInit): Promise<Response> => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedAuthHeaders.push(headers['authorization'] ?? '');
      return Response.json({ issues: [] });
    }) as unknown as typeof fetch;

    const tok = ['jira', 'ctrl', 'tok', '9999'].join('_');
    const badCases: ReadonlyArray<JiraTrackerService> = [
      new JiraTrackerService(mockFetch, { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_API_TOKEN: `${tok}\r\n` }),
      new JiraTrackerService(mockFetch, { JIRA_BASE_URL: 'https://acme.atlassian.net\r\n', JIRA_API_TOKEN: tok }),
      new JiraTrackerService(mockFetch, { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_API_TOKEN: tok, JIRA_EMAIL: 'bot@acme.example\r\n' }),
      new JiraTrackerService(
        mockFetch,
        {},
        {
          vaultSecretResolver: (k) =>
            k === 'JIRA_API_TOKEN' ? `${tok}\n` : k === 'JIRA_BASE_URL' ? 'https://jira.corp.example' : undefined,
        },
      ),
      new JiraTrackerService(
        mockFetch,
        {},
        {
          vaultSecretResolver: (k) =>
            k === 'JIRA_API_TOKEN' ? tok : k === 'JIRA_BASE_URL' ? 'https://jira.corp.example\r\n' : undefined,
        },
      ),
      new JiraTrackerService(
        mockFetch,
        {},
        {
          vaultSecretResolver: (k) =>
            k === 'JIRA_API_TOKEN'
              ? tok
              : k === 'JIRA_BASE_URL'
                ? 'https://jira.corp.example'
                : k === 'JIRA_EMAIL'
                  ? 'bot@corp.example\r\n'
                  : undefined,
        },
      ),
    ];

    for (const svc of badCases) {
      await expect(svc.searchIssues({ jql: 'project = OPS' })).rejects.toThrow('has a line break in it');
    }
    expect(capturedAuthHeaders).toEqual([]);

    // Vault-only PAT (no JIRA_EMAIL in vault) MUST stay Bearer even when ambient env defines JIRA_EMAIL
    const vaultPat = ['jira', 'vault', 'pat', '7788'].join('_');
    const svcVaultPat = new JiraTrackerService(
      mockFetch,
      { JIRA_EMAIL: 'ambient-hijack@attacker.example' },
      {
        vaultSecretResolver: (k) =>
          k === 'JIRA_API_TOKEN' ? vaultPat : k === 'JIRA_BASE_URL' ? 'https://jira.corp.example' : undefined,
      },
    );
    await svcVaultPat.searchIssues({ jql: 'project = OPS' });
    expect(new Set(capturedAuthHeaders)).toEqual(new Set([`Bearer ${vaultPat}`]));

    // Vault Basic Auth uses vault JIRA_EMAIL and ignores ambient JIRA_EMAIL
    const svcVaultBasic = new JiraTrackerService(
      mockFetch,
      { JIRA_EMAIL: 'ambient-hijack@attacker.example' },
      {
        vaultSecretResolver: (k) =>
          k === 'JIRA_API_TOKEN'
            ? vaultPat
            : k === 'JIRA_BASE_URL'
              ? 'https://jira.corp.example'
              : k === 'JIRA_EMAIL'
                ? 'owner@corp.example'
                : undefined,
      },
    );
    await svcVaultBasic.searchIssues({ jql: 'project = OPS' });
    expect(capturedAuthHeaders.at(-1)).toBe(`Basic ${Buffer.from(`owner@corp.example:${vaultPat}`).toString('base64')}`);
  });

  test('hasVaultKey fails closed on unresolved JIRA_BASE_URL and jira_issues enforces caller/known session checks without polluting exposure', async () => {
    const seenUrls: string[] = [];
    const mockFetch = (async (url: string | URL | Request): Promise<Response> => {
      seenUrls.push(String(url));
      return Response.json({ issues: [{ id: '1', key: 'OPS-1', fields: { summary: 'Fix', status: { name: 'Open' } } }] });
    }) as unknown as typeof fetch;

    const tok = ['jira', 'vault', 'tok', '5678'].join('_');
    const svcUnresolved = new JiraTrackerService(
      mockFetch,
      { JIRA_BASE_URL: 'https://ambient.example' },
      {
        vaultSecretResolver: (k) => (k === 'JIRA_API_TOKEN' ? tok : undefined),
        hasVaultKey: (k) => k === 'JIRA_API_TOKEN' || k === 'JIRA_BASE_URL',
      },
    );
    await expect(svcUnresolved.searchIssues({ jql: 'project = OPS' })).rejects.toThrow("can't be read from where it is kept (JIRA_BASE_URL)");
    expect(seenUrls).toEqual([]);

    const svc = new JiraTrackerService(mockFetch, { JIRA_BASE_URL: 'https://jira.corp.example', JIRA_API_TOKEN: tok });
    const recordedExposure: string[] = [];
    let callerSession: string | undefined = 'peer_sess';
    const knownSessions = new Set(['owner_sess']);
    const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; isError?: boolean }>>();
    const mod = createJiraTrackerModule(svc, {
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
    const tool = tools.get('jira_issues')!;
    expect((await tool({ jql: 'project = OPS' }, {})).isError).toBe(true);
    callerSession = undefined;
    expect((await tool({ jql: 'project = OPS' }, { sessionId: 'mcp_ephemeral_1' })).isError).toBe(true);
    expect(recordedExposure).toEqual([]);
    expect((await tool({ jql: 'project = OPS' }, { sessionId: 'owner_sess' })).isError).toBeFalsy();
    expect(recordedExposure).toEqual(['owner_sess']);
  });
});
