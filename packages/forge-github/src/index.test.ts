import { describe, expect, test } from 'bun:test';
import { GitHubForgeService, type GitHubFetchLike } from './index.ts';

describe('forge-github', () => {
  test('creates/lists PRs and fetches check runs via GitHub REST API', async () => {
    const fakeFetch: GitHubFetchLike = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/pulls') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          number: 42,
          title: 'Add feature',
          state: 'open',
          html_url: 'https://github.com/org/repo/pull/42',
          head: { ref: 'feat/x' },
          base: { ref: 'main' },
        }), { status: 201 });
      }
      if (url.includes('/pulls?state=open')) {
        return new Response(JSON.stringify([
          { number: 42, title: 'Add feature', state: 'open', html_url: 'https://github.com/org/repo/pull/42', head: { ref: 'feat/x' }, base: { ref: 'main' } },
        ]), { status: 200 });
      }
      if (url.includes('/check-runs')) {
        return new Response(JSON.stringify({
          check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }],
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const svc = new GitHubForgeService({ fetchImpl: fakeFetch, token: 'test-token' });
    const created = await svc.createPullRequest({ owner: 'org', repo: 'repo', title: 'Add feature', head: 'feat/x', base: 'main' });
    expect(created.number).toBe(42);
    const list = await svc.listPullRequests('org', 'repo');
    expect(list.length).toBe(1);
    const checks = await svc.getChecks('org', 'repo', 'abc123');
    expect(checks[0]?.conclusion).toBe('success');
  });
});
