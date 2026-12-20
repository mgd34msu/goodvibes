import { describe, expect, test } from 'bun:test';
import { GitHubForgeService, type GitHubFetchLike } from '@goodvibes/forge-github';
import { detectCiPushInCommand, parseGitHubRemoteSlug, resolveGitPushTarget } from './auto-watch.ts';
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

  test('autoMintFromCommand isolates watches by opts.projectId without overwriting another project watch', async () => {
    const fakeFetch: GitHubFetchLike = async () => new Response(JSON.stringify({
      check_runs: [{ name: 'ci/test', status: 'completed', conclusion: 'failure' }],
    }), { status: 200 });
    const svc = new CiWatchService(new GitHubForgeService({ fetchImpl: fakeFetch, token: 't' }));
    const watchA = svc.add('acme', 'repo', 'main', { projectId: 'proj-a' });
    await svc.check(watchA.id);
    expect(svc.get(watchA.id)!.lastStatus).toBe('failing');

    const resolveTarget = async () => ({
      owner: 'acme',
      repo: 'repo',
      ref: 'main',
      kind: 'push' as const,
      repoDir: process.cwd(),
    });

    // Pushing under proj-b MUST mint a separate watch for proj-b and leave proj-a's failing state untouched
    const mintB = await svc.autoMintFromCommand('git push origin main', process.cwd(), {
      projectId: 'proj-b',
      resolveTarget,
    });
    expect(mintB.minted).toBe(true);
    expect(mintB.target?.id).not.toBe(watchA.id);
    expect(mintB.target?.projectId).toBe('proj-b');
    expect(svc.get(watchA.id)!.lastStatus).toBe('failing');

    // Pushing again under proj-a deduplicates and re-arms proj-a's watch
    const rearmA = await svc.autoMintFromCommand('git push origin main', process.cwd(), {
      projectId: 'proj-a',
      resolveTarget,
    });
    expect(rearmA.minted).toBe(false);
    expect(rearmA.target?.id).toBe(watchA.id);
    expect(svc.get(watchA.id)!.lastStatus).toBe('pending');
  });

  test('detectCiPushInCommand strips embedded URL credentials across all git push forms and enforces 256-char bounds fail-closed', async () => {
    // 1. Credentials in git push URLs (positional, --repo, --repo=) are stripped to canonical https://github.com/<owner>/<repo>
    const credUser = 'alice';
    const credPass = ['SuperSecret', 'Pass123'].join('');
    const credUrl = ['https://', credUser, ':', credPass, '@github.com/acme/repo.git'].join('');
    for (const cmd of [
      `git push ${credUrl} main`,
      `git push --repo ${credUrl} main`,
      `git push --repo=${credUrl} main`,
    ]) {
      const detected = detectCiPushInCommand(cmd);
      expect(detected).toEqual({
        kind: 'push',
        remoteUrl: 'https://github.com/acme/repo',
        branch: 'main',
      });
      expect(detected?.remoteUrl).not.toContain(credPass);
      expect(detected?.remoteUrl).not.toContain(credUser);
    }

    // 2. Overlong (>256 chars) owner, repo, and branch refs fail closed without throwing in autoMintFromCommand
    const longSlug = 'a'.repeat(300);
    expect(parseGitHubRemoteSlug(`https://github.com/${longSlug}/repo`)).toBeNull();
    expect(parseGitHubRemoteSlug(`https://github.com/acme/${longSlug}`)).toBeNull();
    expect(detectCiPushInCommand(`git push https://github.com/${longSlug}/repo main`)).toBeNull();
    expect(detectCiPushInCommand(`git push https://github.com/acme/repo ${longSlug}`)).toBeNull();
    expect(
      await resolveGitPushTarget(process.cwd(), { kind: 'push', remoteUrl: 'https://github.com/acme/repo', branch: longSlug }),
    ).toBeNull();

    const svc = new CiWatchService(new GitHubForgeService({ token: 't' }));
    const overlongOwner = await svc.autoMintFromCommand(`git push https://github.com/${longSlug}/repo main`, process.cwd());
    expect(overlongOwner.minted).toBe(false);
    const overlongBranch = await svc.autoMintFromCommand(`git push https://github.com/acme/repo ${longSlug}`, process.cwd());
    expect(overlongBranch.minted).toBe(false);
  });
});
