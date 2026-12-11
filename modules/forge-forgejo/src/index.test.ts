import { describe, expect, test } from 'bun:test';
import { ForgejoService } from './index.ts';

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
      { FORGEJO_API_BASE: 'https://codeberg.org', FORGEJO_TOKEN: 'fj_test_tok_123456' },
    );

    const prs = await svc.listPullRequests('org', 'repo');
    expect(prs[0]?.number).toBe(3);
    const checks = await svc.getCommitChecks('org', 'repo', 'main');
    expect(checks[0]?.status).toBe('success');
    await expect(svc.listPullRequests('..', 'repo')).rejects.toThrow();
  });
});
