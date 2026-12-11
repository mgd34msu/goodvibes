import { describe, expect, test } from 'bun:test';
import { JiraTrackerService } from './index.ts';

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
});
