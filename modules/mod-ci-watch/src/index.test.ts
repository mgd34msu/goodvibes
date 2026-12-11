import { describe, expect, test } from 'bun:test';
import { GitHubForgeService, type GitHubFetchLike } from '@goodvibes/forge-github';
import { CiWatchService } from './index.ts';

describe('mod-ci-watch', () => {
  test('reports failing check runs for watched refs', async () => {
    const fakeFetch: GitHubFetchLike = async () => new Response(JSON.stringify({
      check_runs: [
        { name: 'typecheck', status: 'completed', conclusion: 'success' },
        { name: 'unit-tests', status: 'completed', conclusion: 'failure' },
      ],
    }), { status: 200 });
    const svc = new CiWatchService(new GitHubForgeService({ fetchImpl: fakeFetch, token: 't' }));
    const t = svc.add('org', 'repo', 'main');
    const res = await svc.check(t.id);
    expect(res.target.lastStatus).toBe('failing');
    expect(res.target.failingChecks).toEqual(['unit-tests']);
  });
});
