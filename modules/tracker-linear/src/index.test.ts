import { describe, expect, test } from 'bun:test';
import { LinearTrackerService } from './index.ts';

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
});
