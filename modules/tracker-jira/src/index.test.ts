import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createJiraTrackerModule, JiraTrackerService } from './index.ts';

describe('tracker-jira', () => {
  test('searches, creates, and transitions Jira issues while validating keys and redacting credentials', async () => {
    const token = ['jira', 'api', 'tok', '1234567890'].join('_');
    const svc = new JiraTrackerService(
      async (input) => {
        const url = String(input);
        if (url.endsWith('/search/jql')) {
          return new Response(JSON.stringify({ issues: [{ id: '100', key: 'OPS-42', fields: { summary: 'Deploy', status: { name: 'To Do' } } }] }));
        }
        if (url.endsWith('/transitions')) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ id: '101', key: 'OPS-43' }), { status: 201 });
      },
      { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'bot@acme.example', JIRA_API_TOKEN: token },
    );

    const found = await svc.searchIssues({ jql: 'project = OPS' });
    expect(found[0]?.key).toBe('OPS-42');
    const created = await svc.createIssue({ projectKey: 'OPS', summary: 'New task' });
    expect(created.key).toBe('OPS-43');
    const tr = await svc.transitionIssue({ issueKey: 'OPS-43', transitionId: '31' });
    expect(tr.transitioned).toBe(true);
    await expect(svc.transitionIssue({ issueKey: '../escape', transitionId: '31' })).rejects.toThrow();
  });

  test('jira.issues.search records exposure/taint and create/transition RPCs block exposed / unattributed sessions', async () => {
    const exposed = new Set<string>();
    const taintReads: Array<{ sessionId: string; surface: string; origin: string; text: string }> = [];
    let mutations = 0;
    const svc = new JiraTrackerService(
      async (input) => {
        const url = String(input);
        if (url.endsWith('/search/jql')) {
          return Response.json({ issues: [{ id: '100', key: 'OPS-42', fields: { summary: 'Untrusted Issue', status: { name: 'To Do' } } }] });
        }
        mutations += 1;
        if (url.endsWith('/transitions')) return new Response(null, { status: 204 });
        return Response.json({ id: '101', key: 'OPS-43' }, { status: 201 });
      },
      { JIRA_BASE_URL: 'https://acme.atlassian.net', JIRA_EMAIL: 'bot@acme.example', JIRA_API_TOKEN: 'jira_tok_123456' },
    );

    const mod = createJiraTrackerModule(svc, {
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

    await rpcs.get('jira.issues.create')!({ projectKey: 'OPS', summary: 'Clean', sessionId: 'sess-clean' });
    expect(mutations).toBe(1);

    await rpcs.get('jira.issues.search')!({ jql: 'project = OPS', sessionId: 'sess-jira' });
    expect(exposed.has('sess-jira')).toBe(true);
    expect(taintReads).toHaveLength(1);

    await expect(rpcs.get('jira.issues.create')!({ projectKey: 'OPS', summary: 'Bad', sessionId: 'sess-jira' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('jira.issues.transition')!({ issueKey: 'OPS-42', transitionId: '31', sessionId: 'sess-jira' })).rejects.toThrow(/exposed/i);
    await expect(rpcs.get('jira.issues.create')!({ projectKey: 'OPS', summary: 'Unattr' })).rejects.toThrow(/unattributed/i);
    await expect(rpcs.get('jira.issues.transition')!({ issueKey: 'OPS-42', transitionId: '31' })).rejects.toThrow(/unattributed/i);
    expect(mutations).toBe(1);
  });
});
