import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { GitHubForgeService, type GitHubFetchLike } from '@goodvibes/forge-github';
import { detectCiPushInCommand, parseGitHubRemoteSlug, resolveGitPushTarget } from './auto-watch.ts';
import {
  CiWatchService,
  CiWatchValidationError,
  createCiWatchModule,
  isCiWatchValidationError,
  selectLatestGitLabPipelineChecks,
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

  test('ci.watch.add and ci.watch.remove register with admin riskClass, policy revocation blocks unpinned continuations, GitLab selects latest pipeline only, dynamic extraSecrets redact write+read, and webhook validation throws CiWatchValidationError', async () => {
    const db = new Database(':memory:');
    try {
      let liveSecrets: string[] = [];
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
        { getExtraSecrets: () => liveSecrets },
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
          getExtraSecrets: () => liveSecrets,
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

      // M-15: Dynamic extraSecrets redact check names, job log excerpts, persisted DB rows, and live reads
      const customSecret = ['CUSTOM', 'VAULT', 'NONPREFIX', '987654'].join('_');
      const lateSecret = ['LATE', 'ADDED', 'VAULT', '112233'].join('_');
      liveSecrets = [customSecret];
      const secWatch = svc.add('acme', 'sec-repo', 'main', { forge: 'forgejo' });
      const ingested = svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'sec-repo',
        ref: 'main',
        checks: [{
          name: `job-${customSecret}`,
          status: 'completed',
          conclusion: 'failure',
          jobLogExcerpt: `failed with ${customSecret} and ${lateSecret}`,
        }],
      });
      expect(ingested.checks[0]!.name).not.toContain(customSecret);
      expect(ingested.checks[0]!.jobLogExcerpt).not.toContain(customSecret);
      const dbRow = db.query<{ last_job_log_excerpt: string | null }, [string]>(
        'SELECT last_job_log_excerpt FROM mod_ci_watch_targets WHERE id = ?',
      ).get(secWatch.id);
      expect(dbRow?.last_job_log_excerpt ?? '').not.toContain(customSecret);
      // Newly added vault secret is also redacted on read
      liveSecrets = [customSecret, lateSecret];
      expect(svc.get(secWatch.id)?.lastJobLogExcerpt ?? '').not.toContain(lateSecret);
      expect(svc.list().find((t) => t.id === secWatch.id)?.lastJobLogExcerpt ?? '').not.toContain(lateSecret);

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

  test('incremental webhook re-redacts persisted failingChecks against newly added extraSecrets and redacts returned/onFailure targets', async () => {
    const db = new Database(':memory:');
    try {
      const lateCheckSecret = ['LATE', 'CHECK', 'SECRET', '424242'].join('_');
      let liveSecrets: string[] = [];
      let resolveWatch2Callback!: (snap: { readonly failingChecks: readonly string[]; readonly lastJobLogExcerpt?: string | undefined }) => void;
      const watch2CallbackP = new Promise<{ readonly failingChecks: readonly string[]; readonly lastJobLogExcerpt?: string | undefined }>((r) => {
        resolveWatch2Callback = r;
      });
      let watch2Id = '';

      const svc = new CiWatchService(undefined, db, {
        getExtraSecrets: () => liveSecrets,
        onFailure: (target) => {
          if (target.id === watch2Id) {
            resolveWatch2Callback({
              failingChecks: [...target.failingChecks],
              lastJobLogExcerpt: target.lastJobLogExcerpt,
            });
          }
        },
      });

      const watch = svc.add('acme', 'inc-redaction', 'main', { forge: 'forgejo' });

      // Step 1: Persist a failing check before `lateCheckSecret` is registered in extraSecrets
      svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'inc-redaction',
        ref: 'main',
        complete: true,
        checks: [{
          name: `lint-${lateCheckSecret}`,
          status: 'completed',
          conclusion: 'failure',
          jobLogExcerpt: `err=${lateCheckSecret}`,
        }],
      });

      // Step 2: Register `lateCheckSecret` in extraSecrets, then receive an incremental (`complete: false`) webhook
      liveSecrets = [lateCheckSecret];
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
      expect(incAdded.matched[0]!.failingChecks.join(',')).not.toContain(lateCheckSecret);
      expect(incAdded.matched[0]!.lastJobLogExcerpt ?? '').not.toContain(lateCheckSecret);

      // Step 3: Incremental passing check for the originally-failing check name matches its re-redacted form and clears it
      const incCleared = svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'inc-redaction',
        ref: 'main',
        complete: false,
        checks: [{
          name: `lint-${lateCheckSecret}`,
          status: 'completed',
          conclusion: 'success',
        }],
      });
      expect(incCleared.matched[0]!.failingChecks).toEqual(['unit-tests']);

      // Step 4: Verify onFailure receives redacted target when transitioning from pending -> failing with newly added extraSecret
      const watch2 = svc.add('acme', 'inc-redaction-2', 'main', { forge: 'forgejo' });
      watch2Id = watch2.id;
      const transition = svc.ingestWebhookCheckEvent({
        forge: 'forgejo',
        owner: 'acme',
        repo: 'inc-redaction-2',
        ref: 'main',
        complete: false,
        checks: [{
          name: `build-${lateCheckSecret}`,
          status: 'completed',
          conclusion: 'failure',
          jobLogExcerpt: `leaked ${lateCheckSecret}`,
        }],
      });
      expect(transition.newlyFailing).toHaveLength(1);
      expect(transition.newlyFailing[0]!.id).toBe(watch2.id);
      expect(transition.newlyFailing[0]!.failingChecks.join(',')).not.toContain(lateCheckSecret);
      const lastCallback = await watch2CallbackP;
      expect(lastCallback.failingChecks.length).toBe(1);
      expect(lastCallback.failingChecks.join(',')).not.toContain(lateCheckSecret);
      expect(lastCallback.lastJobLogExcerpt ?? '').not.toContain(lateCheckSecret);

      expect(watch.id).toBeTruthy();
      svc.dispose();
    } finally {
      db.close();
    }
  });
});
