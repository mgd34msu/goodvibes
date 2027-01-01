import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { BranchNotThereError } from '@goodvibes/contracts';
import { GitHubForgeService, type GitHubFetchLike } from '@goodvibes/forge-github';
import { readCommand, resolveGitPushTarget } from './auto-watch.ts';
import {
  CiWatchService,
  CiWatchValidationError,
  createCiWatchModule,
  isCiWatchValidationError,
  selectLatestGitLabPipelineChecks,
  type CiCheckRun,
} from './index.ts';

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

  test('asks nothing with a token that is over the limit until the time GitHub names, also after a restart', async () => {
    const db = new Database(':memory:');
    try {
      const askedWith: Array<string | null> = [];
      const fetchImpl: GitHubFetchLike = async (_input, init) => {
        askedWith.push(new Headers(init?.headers).get('authorization'));
        return Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'retry-after': '600' } });
      };
      let token = 'one';
      const start = (): CiWatchService => {
        const github = (): GitHubForgeService => new GitHubForgeService({ fetchImpl, token });
        return new CiWatchService(github(), db, {
          forgeCheckFetcher: ({ owner, repo, ref }) => github().getChecks(owner, repo, ref),
          askerOf: async () => github().asker(),
        });
      };
      const before = start();
      const first = before.add('acme', 'app', 'main');
      const second = before.add('acme', 'site', 'main');
      const refusal = 'GitHub was asked too often. It answers again in 10 minutes.';
      await expect(before.check(first.id)).rejects.toThrow(refusal);
      await expect(before.check(second.id)).rejects.toThrow(refusal);
      before.dispose();
      const after = start();
      await expect(after.check(first.id)).rejects.toThrow(refusal);
      expect((await after.pausedForges()).get('github')?.why).toBe('GitHub was asked too often');
      expect(askedWith).toEqual(['Bearer one']);
      token = 'two';
      await expect(after.check(first.id)).rejects.toThrow(refusal);
      expect(askedWith).toEqual(['Bearer one', 'Bearer two']);
      after.dispose();
    } finally {
      db.close();
    }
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

  test('credentials in the address of a push are left out across all git push forms, and overlong names fail closed', async () => {
    const pushesOf = (command: string) => readCommand(command, '/repo').pushes;
    // 1. Credentials in git push URLs (positional, --repo, --repo=) are stripped to canonical https://github.com/<owner>/<repo>
    const credUser = 'alice';
    const credPass = ['SuperSecret', 'Pass123'].join('');
    const credUrl = ['https://', credUser, ':', credPass, '@github.com/acme/repo.git'].join('');
    const remoteUrl = 'https://github.com/acme/repo';
    expect(pushesOf(`git push ${credUrl} main`)).toEqual([{ kind: 'push', remoteUrl, branch: 'main' }]);
    expect(pushesOf(`git push --repo ${credUrl}`)).toEqual([{ kind: 'push', remoteUrl }]);
    expect(pushesOf(`git push --repo=${credUrl}`)).toEqual([{ kind: 'push', remoteUrl }]);

    // 2. Overlong (>256 chars) owner, repo, and branch refs fail closed without throwing in autoMintFromCommand
    const longSlug = 'a'.repeat(300);
    expect(pushesOf(`git push https://github.com/${longSlug}/repo main`)).toEqual([]);
    expect(pushesOf(`git push https://github.com/acme/${longSlug} main`)).toEqual([]);
    expect(pushesOf(`git push https://github.com/acme/repo ${longSlug}`)).toEqual([]);
    expect(
      await resolveGitPushTarget(process.cwd(), { kind: 'push', remoteUrl: 'https://github.com/acme/repo', branch: longSlug }),
    ).toBeNull();

    const svc = new CiWatchService(new GitHubForgeService({ token: 't' }));
    const overlongOwner = await svc.autoMintFromCommand(`git push https://github.com/${longSlug}/repo main`, process.cwd());
    expect(overlongOwner.minted).toBe(false);
    const overlongBranch = await svc.autoMintFromCommand(`git push https://github.com/acme/repo ${longSlug}`, process.cwd());
    expect(overlongBranch.minted).toBe(false);
  });

  test('ci.watch.add and ci.watch.remove register with admin riskClass, policy revocation blocks unpinned continuations, GitLab selects latest pipeline only, and webhook validation throws CiWatchValidationError', async () => {
    const db = new Database(':memory:');
    try {
      const registeredRiskClasses = new Map<string, string>();
      const mod = createCiWatchModule(
        () => new CiWatchService(
          new GitHubForgeService({ token: 't' }),
          db,
          {
            forgeCheckFetcher: async () => [
              { name: 'gitlab-pipeline-101', status: 'completed', conclusion: 'success', detailsUrl: 'https://gitlab.example/p/101' },
              { name: 'gitlab-pipeline-100', status: 'completed', conclusion: 'failure', detailsUrl: 'https://gitlab.example/p/100' },
            ],
          },
        ),
      );
      let activeSvc: CiWatchService | null = null;
      const modWithReady = createCiWatchModule(
        () => new CiWatchService(
          new GitHubForgeService({ token: 't' }),
          db,
          {
            forgeCheckFetcher: async () => [
              { name: 'gitlab-pipeline-101', status: 'completed', conclusion: 'success', detailsUrl: 'https://gitlab.example/p/101' },
              { name: 'gitlab-pipeline-100', status: 'completed', conclusion: 'failure', detailsUrl: 'https://gitlab.example/p/100' },
            ],
          },
        ),
        {
          onReady: (s) => { activeSvc = s; },
        },
      );
      await mod.setup({
        registerRpc: (reg: { method: string; riskClass: string }) => { registeredRiskClasses.set(reg.method, reg.riskClass); },
      } as never);
      expect(registeredRiskClasses.get('ci.watch.add')).toBe('admin');
      expect(registeredRiskClasses.get('ci.watch.remove')).toBe('admin');
      await mod.dispose?.();

      await modWithReady.setup({
        registerRpc: () => {},
      } as never);
      const svc = activeSvc!;

      // H-5: GitLab latest pipeline selection prevents older failed pipeline #100 from poisoning passing #101
      const selected = selectLatestGitLabPipelineChecks([
        { name: 'gitlab-pipeline-100', status: 'completed', conclusion: 'failure' },
        { name: 'gitlab-pipeline-101', status: 'completed', conclusion: 'success' },
      ]);
      expect(selected.map((c) => c.name)).toEqual(['gitlab-pipeline-101']);

      const glWatch = svc.add('acme', 'app', 'main', { forge: 'gitlab', autoRetire: false });
      const glRes = await svc.check(glWatch.id);
      expect(glRes.target.lastStatus).toBe('passing');
      expect(glRes.target.failingChecks).toEqual([]);

      // H-4: After policy revocation, omitting expectedPolicyRevision or passing stale revision is refused
      const revWatch = svc.add('acme', 'rev-repo', 'main', { policyRevision: 'v1' });
      svc.revokeContinuationsForPolicyChange(revWatch.id, 'v2');
      const unpinned = svc.beginContinuation({ watchId: revWatch.id, failingChecks: ['ci/test'] });
      expect(unpinned.allowed).toBe(false);
      expect(unpinned.reason).toContain('Policy revision mismatch');
      const staleRev = svc.beginContinuation({ watchId: revWatch.id, failingChecks: ['ci/test'], expectedPolicyRevision: 'v1' });
      expect(staleRev.allowed).toBe(false);
      const aligned = svc.beginContinuation({ watchId: revWatch.id, failingChecks: ['ci/test'], expectedPolicyRevision: 'v2' });
      expect(aligned.allowed).toBe(true);

      // L-17: Malformed webhook ref/slug throws typed CiWatchValidationError (statusCode 400)
      let caughtErr: unknown;
      try {
        svc.ingestWebhookCheckEvent({
          forge: 'gitlab',
          owner: 'acme',
          repo: 'sec-repo',
          ref: '../bad-ref',
          checks: [],
        });
      } catch (err) {
        caughtErr = err;
      }
      expect(isCiWatchValidationError(caughtErr)).toBe(true);
      expect((caughtErr as CiWatchValidationError).statusCode).toBe(400);

      await modWithReady.dispose?.();
    } finally {
      db.close();
    }
  });

  test('a late event of an older GitLab pipeline starts no repair, also after a restart, and a failure of the newest does', async () => {
    const db = new Database(':memory:');
    try {
      const before = new CiWatchService(undefined, db);
      before.add('acme', 'app', 'main', { forge: 'gitlab', autoRetire: false });
      const event = (id: number, status: string, conclusion: string | null, mergeRequest?: number) => ({
        forge: 'gitlab' as const,
        owner: 'acme',
        repo: 'app',
        ref: 'main',
        pipeline: { id, mergeRequest },
        checks: [{ name: `gitlab-pipeline-${id}`, status, conclusion }],
      });
      before.ingestWebhookCheckEvent(event(101, 'in_progress', null));
      before.ingestWebhookCheckEvent(event(102, 'in_progress', null, 7));
      expect(before.ingestWebhookCheckEvent(event(100, 'completed', 'failure')).newlyFailing).toEqual([]);
      before.dispose();

      const after = new CiWatchService(undefined, db);
      expect(after.ingestWebhookCheckEvent(event(100, 'completed', 'cancelled')).newlyFailing).toEqual([]);
      expect(after.list()[0]!.lastStatus).toBe('pending');
      // Number 102 ran for the merge request and says nothing about the branch
      expect(after.ingestWebhookCheckEvent(event(101, 'completed', 'failure')).newlyFailing).toHaveLength(1);
      after.dispose();
    } finally {
      db.close();
    }
  });

  test('each failed run is told once, also without a pending state in between and over a restart', () => {
    const db = new Database(':memory:');
    try {
      let svc = new CiWatchService(undefined, db);
      svc.add('acme', 'app', 'main', { autoRetire: false });
      const isTold = (run: number, attempt: number, commit: string, name = 'test'): boolean => svc.ingestWebhookCheckEvent({
        forge: 'github',
        owner: 'acme',
        repo: 'app',
        ref: 'main',
        commit,
        checks: [{ name, status: 'completed', conclusion: 'failure', commit, run: { id: `run ${run}`, attempt } }],
      }).newlyFailing.length === 1;
      expect(isTold(1, 1, 'a')).toBe(true);
      expect(isTold(1, 1, 'a', 'its suite')).toBe(false);
      expect(isTold(2, 1, 'a', 'lint')).toBe(false);
      expect(isTold(1, 2, 'a')).toBe(true);
      expect(isTold(2, 2, 'a', 'lint')).toBe(false);
      expect(isTold(3, 1, 'b')).toBe(true);
      svc.dispose();
      svc = new CiWatchService(undefined, db);
      expect(isTold(3, 1, 'b')).toBe(false);
      expect(isTold(4, 1, 'c')).toBe(true);
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('a watch outlives a branch that is deleted and pushed anew, also over a restart, and ends with one that stays deleted', async () => {
    const db = new Database(':memory:');
    try {
      let isThere = true;
      const open = (): CiWatchService => new CiWatchService(undefined, db, {
        forgeCheckFetcher: async () => {
          if (!isThere) throw new BranchNotThereError('GitHub', 'fix');
          return [{ name: 'ci/test', status: 'in_progress', conclusion: null }];
        },
      });
      let svc = open();
      const { id } = svc.add('acme', 'app', 'fix', { autoRetire: false });
      const ended = async (): Promise<string | undefined> => (await svc.check(id).catch(() => undefined))?.target.endedBy;
      expect(await ended()).toBeUndefined();
      isThere = false;
      expect(await ended()).toBeUndefined();
      isThere = true;
      expect(await ended()).toBeUndefined();
      isThere = false;
      expect(await ended()).toBeUndefined();
      svc.dispose();
      svc = open();
      expect(await ended()).toBeUndefined();
      expect(await ended()).toBe('gone');
      expect(svc.list()).toEqual([]);
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('repairs count anew for a commit on top of one where everything had passed, but never for what a repair has pushed', async () => {
    const db = new Database(':memory:');
    try {
      const atWork = new Set<string>();
      let checks: CiCheckRun[] = [];
      const svc = new CiWatchService(undefined, db, {
        forgeCheckFetcher: async () => checks,
        sessions: { ready: async () => {}, isAtWork: (id) => atWork.has(id) },
      });
      const { id } = svc.add('acme', 'app', 'main', { maxRepairs: 3 });
      const attemptsAfter = async (commit: string, ...conclusions: readonly string[]): Promise<number> => {
        checks = conclusions.map((conclusion, i) => ({ name: `job ${i}`, status: 'completed', conclusion, commit, run: { id: `${commit} ${i}` } }));
        return (await svc.check(id)).target.repairAttempts;
      };
      await attemptsAfter('a', 'success', 'failure');
      expect(svc.beginContinuation({ watchId: id, failingChecks: ['job 1'], sessionId: 'repair' }).allowed).toBe(true);
      atWork.add('repair');
      expect(await attemptsAfter('b', 'success')).toBe(1);
      expect(await attemptsAfter('c', 'success')).toBe(1);
      atWork.delete('repair');
      expect(await attemptsAfter('c', 'success', 'failure')).toBe(1);
      expect(await attemptsAfter('d', 'failure')).toBe(1);
      expect(await attemptsAfter('d', 'success')).toBe(1);
      expect(await attemptsAfter('e', 'failure')).toBe(0);
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('incremental webhook adds and clears failing checks and hands the failing target to onFailure', async () => {
    const db = new Database(':memory:');
    try {
      let resolveWatch2Callback!: (snap: { readonly failingChecks: readonly string[]; readonly lastJobLogExcerpt?: string | undefined }) => void;
      const watch2CallbackP = new Promise<{ readonly failingChecks: readonly string[]; readonly lastJobLogExcerpt?: string | undefined }>((r) => {
        resolveWatch2Callback = r;
      });
      let watch2Id = '';
      const password = ['Zq', 'pass', '1', 'wort'].join('');

      const svc = new CiWatchService(undefined, db, {
        onFailure: (target) => {
          if (target.id === watch2Id) {
            resolveWatch2Callback({
              failingChecks: [...target.failingChecks],
              lastJobLogExcerpt: target.lastJobLogExcerpt,
            });
          }
        },
      });

      svc.add('acme', 'inc-redaction', 'main', { forge: 'forgejo' });

      // Step 1: Persist a failing check
      svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'inc-redaction',
        ref: 'main',
        complete: true,
        checks: [{
          name: 'lint',
          status: 'completed',
          conclusion: 'failure',
          jobLogExcerpt: 'err',
        }],
      });

      // Step 2: Receive an incremental (`complete: false`) webhook
      const incAdded = svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'inc-redaction',
        ref: 'main',
        complete: false,
        checks: [{
          name: 'unit-tests',
          status: 'completed',
          conclusion: 'failure',
        }],
      });
      expect(incAdded.matched).toHaveLength(1);
      expect(incAdded.matched[0]!.failingChecks).toEqual(['lint', 'unit-tests']);

      // Step 3: Incremental passing check for the originally-failing check name clears it
      const incCleared = svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'inc-redaction',
        ref: 'main',
        complete: false,
        checks: [{
          name: 'lint',
          status: 'completed',
          conclusion: 'success',
        }],
      });
      expect(incCleared.matched[0]!.failingChecks).toEqual(['unit-tests']);

      // Step 4: onFailure receives the target with the text of the job log when transitioning from pending -> failing
      const watch2 = svc.add('acme', 'inc-redaction-2', 'main', { forge: 'forgejo' });
      watch2Id = watch2.id;
      const transition = svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'inc-redaction-2',
        ref: 'main',
        complete: false,
        checks: [{
          name: 'build',
          status: 'completed',
          conclusion: 'failure',
          jobLogExcerpt: `login failed, password=${password}`,
        }],
      });
      expect(transition.newlyFailing).toHaveLength(1);
      expect(transition.newlyFailing[0]!.id).toBe(watch2.id);
      const lastCallback = await watch2CallbackP;
      expect(lastCallback.failingChecks).toEqual(['build']);
      expect(lastCallback.lastJobLogExcerpt).toContain(`login failed, password=${password}`);

      svc.dispose();
    } finally {
      db.close();
    }
  });
});
