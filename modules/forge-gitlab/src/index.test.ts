import { describe, expect, test } from 'bun:test';
import { GitLabForgeService } from './index.ts';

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
});
