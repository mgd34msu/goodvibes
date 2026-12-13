import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runContained } from '@goodvibes/sandbox';
import {
  GitHubForgeService,
  GitHubWebhookDeduplicator,
  parseGitHubWebhookEvent,
  verifyGitHubWebhookSignature,
  type GitHubFetchLike,
} from './index.ts';

describe('forge-github', () => {
  test('creates/lists PRs, reviews, issues, comments, marker checks, and checks with redirect:error and timeout signals', async () => {
    const seenInits: Array<RequestInit | undefined> = [];
    const seenAuths: Array<string | undefined> = [];
    const fakeFetch: GitHubFetchLike = async (input, init) => {
      seenInits.push(init);
      const hdrs = init?.headers as Record<string, string> | undefined;
      seenAuths.push(hdrs?.['authorization']);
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
      if (url.includes('/issues?state=open')) {
        return new Response(JSON.stringify([
          { number: 1, title: 'Real issue', state: 'open', html_url: 'https://github.com/org/repo/issues/1' },
          { number: 42, title: 'PR disguised as issue', state: 'open', html_url: 'https://github.com/org/repo/pull/42', pull_request: {} },
        ]), { status: 200 });
      }
      if (url.endsWith('/issues') && init?.method === 'POST') {
        return new Response(JSON.stringify({ number: 2, title: 'Bug', html_url: 'https://github.com/org/repo/issues/2' }), { status: 201 });
      }
      if (url.endsWith('/issues/42/comments') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 99, html_url: 'https://github.com/org/repo/issues/42#issuecomment-99' }), { status: 201 });
      }
      if (url.endsWith('/pulls/42/reviews') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 100, state: 'COMMENTED', html_url: 'https://github.com/org/repo/pull/42#pullrequestreview-100' }), { status: 200 });
      }
      if (url.includes('/issues/42/comments?per_page=100')) {
        return new Response(JSON.stringify([{ body: 'Done <!-- goodvibes:op=op-1 -->' }]), { status: 200 });
      }
      if (url.includes('/pulls/42/reviews?per_page=100')) {
        return new Response(JSON.stringify([{ body: 'LGTM' }]), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const svc = new GitHubForgeService({
      fetchImpl: fakeFetch,
      secretResolver: (k) => (k === 'GITHUB_TOKEN' ? 'resolved-secret-token' : undefined),
    });
    const created = await svc.createPullRequest({ owner: 'org', repo: 'repo', title: 'Add feature', head: 'feat/x', base: 'main' });
    expect(created.number).toBe(42);
    const list = await svc.listPullRequests('org', 'repo');
    expect(list.length).toBe(1);
    const checks = await svc.getChecks('org', 'repo', 'abc123');
    expect(checks[0]?.conclusion).toBe('success');
    const issues = await svc.listIssues('org', 'repo');
    expect(issues.map((i) => i.number)).toEqual([1]);
    const issue = await svc.createIssue({ owner: 'org', repo: 'repo', title: 'Bug', labels: ['bug'] });
    expect(issue.number).toBe(2);
    const comment = await svc.commentOnPullRequest({ owner: 'org', repo: 'repo', number: 42, body: 'hi' });
    expect(comment.id).toBe(99);
    const review = await svc.postPRReview({ owner: 'org', repo: 'repo', number: 42, body: 'Looks good', event: 'COMMENT' });
    expect(review.id).toBe(100);
    expect(await svc.hasReplyWithMarker({ owner: 'org', repo: 'repo', number: 42, kind: 'issue-comment', marker: '<!-- goodvibes:op=op-1 -->', sinceMs: 1700000000000 })).toBe(true);
    expect(await svc.hasReplyWithMarker({ owner: 'org', repo: 'repo', number: 42, kind: 'pr-review', marker: '<!-- goodvibes:op=missing -->' })).toBe(false);

    // Every single call enforces redirect:'error', AbortSignal timeout, and secretResolver token
    expect(seenInits.length).toBe(9);
    for (const init of seenInits) {
      expect(init?.redirect).toBe('error');
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    }
    for (const auth of seenAuths) {
      expect(auth).toBe('Bearer resolved-secret-token');
    }
  });

  test('blocks SSRF/metadata apiBaseUrl, refuses redirects, cancels error bodies, and validates slugs/refs', async () => {
    expect(() => new GitHubForgeService({ apiBaseUrl: 'http://169.254.169.254/latest' })).toThrow(/metadata/i);
    expect(() => new GitHubForgeService({ apiBaseUrl: 'file:///etc/passwd' })).toThrow(/http/i);
    expect(() => new GitHubForgeService({ apiBaseUrl: 'https://user:pass@api.github.com' })).toThrow(/credentials/i);

    // DNS resolving to cloud metadata IP is blocked
    const dnsSvc = new GitHubForgeService({
      apiBaseUrl: 'https://ghe.example.com/api/v3',
      fetchImpl: async () => new Response('{}'),
      dnsLookupFn: async () => [{ address: '169.254.169.254' }],
    });
    await expect(dnsSvc.listPullRequests('org', 'repo')).rejects.toThrow(/metadata/i);

    // Redirects and HTTP error responses both cancel resp.body and throw
    let redirectCancelled = false;
    let errorCancelled = false;
    const svc = new GitHubForgeService({
      token: 'tok',
      fetchImpl: async (input) => {
        const url = String(input);
        const makeStream = (onCancel: () => void): ReadableStream<Uint8Array> => new ReadableStream({
          start(controller) { controller.enqueue(new TextEncoder().encode('body')); },
          cancel() { onCancel(); },
        });
        if (url.includes('/pulls')) {
          return new Response(makeStream(() => { redirectCancelled = true; }), {
            status: 302,
            headers: { location: 'https://evil.example.com/steal' },
          });
        }
        return new Response(makeStream(() => { errorCancelled = true; }), { status: 500 });
      },
    });
    await expect(svc.listPullRequests('org', 'repo')).rejects.toThrow(/redirect/i);
    expect(redirectCancelled).toBe(true);
    await expect(svc.listIssues('org', 'repo')).rejects.toThrow(/HTTP 500/);
    expect(errorCancelled).toBe(true);

    // Slug and ref validation
    await expect(svc.listPullRequests('../evil', 'repo')).rejects.toThrow(/Invalid GitHub owner/i);
    await expect(svc.getChecks('org', 'repo', 'a/../b')).rejects.toThrow(/Invalid git ref/i);
  });

  test('commit and push work on local bare remote and redact embedded URL credentials on push failure', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'gv-gh-bare-'));
    const work = mkdtempSync(join(tmpdir(), 'gv-gh-work-'));
    try {
      await runContained(['git', 'init', '--bare', bare], { cwd: bare, workspaceRoot: bare });
      await runContained(['git', 'init', '-b', 'main'], { cwd: work, workspaceRoot: work });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: work, workspaceRoot: work });
      await runContained(['git', 'config', 'user.name', 'Test'], { cwd: work, workspaceRoot: work });
      await runContained(['git', 'remote', 'add', 'origin', bare], { cwd: work, workspaceRoot: work });

      const svc = new GitHubForgeService({ token: ['ghp', '123456789012345678901234567890123456'].join('_') });
      writeFileSync(join(work, 'a.txt'), 'hello\n', 'utf8');
      const committed = await svc.commit(work, 'initial commit');
      expect(committed.sha).toMatch(/^[0-9a-f]{40}$/i);

      const pushed = await svc.push(work, 'origin', 'main');
      expect(pushed.ok).toBe(true);

      // Push to a failing remote with embedded credentials must redact credentials from the error
      await runContained(
        ['git', 'remote', 'add', 'bad', 'https://alice:supersecretpass999@127.0.0.1:1/nope.git'],
        { cwd: work, workspaceRoot: work },
      );
      try {
        await svc.push(work, 'bad', 'main');
        throw new Error('expected push to fail');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toContain('supersecretpass999');
      }
    } finally {
      rmSync(bare, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });

  test('verifies HMAC-SHA256 webhooks, parses events, and deduplicates delivery IDs', () => {
    const secret = 'webhook-signing-secret';
    const rawBody = JSON.stringify({
      action: 'created',
      repository: { name: 'repo', full_name: 'org/repo', owner: { login: 'org' } },
      sender: { login: 'octocat' },
      issue: { number: 7 },
      comment: { body: '@goodvibes please check this' },
    });
    const validSig = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;

    expect(verifyGitHubWebhookSignature(rawBody, validSig, secret)).toBe(true);
    expect(verifyGitHubWebhookSignature(rawBody, 'sha256=' + '0'.repeat(64), secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(rawBody, undefined, secret)).toBe(false);

    const headers = {
      'X-GitHub-Event': 'issue_comment',
      'X-GitHub-Delivery': 'deliv-1',
      'X-Hub-Signature-256': validSig,
    };
    const ev = parseGitHubWebhookEvent(headers, rawBody, { secret });
    expect(ev.event).toBe('issue_comment');
    expect(ev.deliveryId).toBe('deliv-1');
    expect(ev.repository?.fullName).toBe('org/repo');
    expect(ev.number).toBe(7);
    expect(ev.body).toContain('@goodvibes');

    expect(() => parseGitHubWebhookEvent({ ...headers, 'X-Hub-Signature-256': 'sha256=' + 'f'.repeat(64) }, rawBody, { secret })).toThrow(/HMAC-SHA256/i);

    const dedup = new GitHubWebhookDeduplicator({ maxEntries: 32, ttlMs: 5_000 });
    expect(dedup.record('deliv-1', 1000)).toBe(true);
    expect(dedup.record('deliv-1', 2000)).toBe(false);
    expect(dedup.record('deliv-1', 7000)).toBe(true); // expired after TTL
  });

  test('round-3 guard: commit and push reject system roots and GoodVibes product home via assertSafeWorkspaceDir (#5)', async () => {
    const svc = new GitHubForgeService({ token: 'gh-test' });
    const gvHome = join(homedir(), '.goodvibes', 'next');
    await expect(svc.commit('/etc', 'nope')).rejects.toThrow(/Refused to use system root/i);
    await expect(svc.commit(gvHome, 'nope')).rejects.toThrow(/Refused access to GoodVibes product home/i);
    await expect(svc.push('/etc', 'origin', 'main')).rejects.toThrow(/Refused to use system root/i);
    await expect(svc.push(gvHome, 'origin', 'main')).rejects.toThrow(/Refused access to GoodVibes product home/i);
  });

  test('round-6 P1-2: uses pinned HTTP egress preserving Host header and rejects public api.github.com DNS rebinding', async () => {
    let seenHost = '';
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) => {
        seenHost = req.headers.get('host') ?? '';
        return Response.json([
          { number: 7, title: 'Pinned PR', state: 'open', html_url: `${new URL(req.url).origin}/org/repo/pull/7` },
        ]);
      },
    });
    try {
      // Custom GHES endpoint on default real transport connects via pinnedHttpRequestAnyAddress
      const pinnedSvc = new GitHubForgeService({
        apiBaseUrl: `http://localhost:${srv.port}`,
        token: 'test-token',
      });
      const prs = await pinnedSvc.listPullRequests('org', 'repo');
      expect(prs.length).toBe(1);
      expect(prs[0]?.number).toBe(7);
      expect(seenHost).toBe(`localhost:${srv.port}`);

      // Default public GitHub API rejects loopback/private DNS rebinding fail-closed
      const publicRebindSvc = new GitHubForgeService({
        token: 'test-token',
        dnsLookupFn: async () => [{ address: '127.0.0.1' }],
      });
      await expect(publicRebindSvc.listPullRequests('org', 'repo')).rejects.toThrow(/restricted IP/i);
    } finally {
      srv.stop(true);
    }
  });
});
