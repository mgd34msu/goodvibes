import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModuleContext, RiskClass, RpcMethodRegistration, SessionEvent } from '@goodvibes/contracts';
import { runContained } from '@goodvibes/sandbox';
import {
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  discoverRepoLayout,
  ForgeGitHardeningError,
} from './git-hardening.ts';
import {
  createForgeGitHubModule,
  GitHubForgeService,
  GitHubWebhookDeduplicator,
  parseGitHubWebhookEvent,
  verifyGitHubWebhookSignature,
  type GitHubFetchLike,
} from './index.ts';

describe('forge-github', () => {
  test('creates/lists PRs, reviews, issues, comments, marker checks, and checks with redirect:error and a signal that ends them', async () => {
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

    // Every single call refuses redirects, can be ended, and has the token of the secretResolver
    expect(seenInits.length).toBe(11);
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
    await expect(svc.listPullRequests('org', 'repo')).rejects.toThrow(/HTTP 302/);
    expect(redirectCancelled).toBe(true);
    await expect(svc.listIssues('org', 'repo')).rejects.toThrow(/HTTP 500/);
    expect(errorCancelled).toBe(true);

    // Slug and ref validation
    await expect(svc.listPullRequests('../evil', 'repo')).rejects.toThrow(/Invalid GitHub owner/i);
    await expect(svc.getChecks('org', 'repo', 'a/../b')).rejects.toThrow(/Invalid git ref/i);
  });

  test('commit works, push blocks local/file/pushurl remotes, and redacts embedded URL credentials on push failure', async () => {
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

      // Local filesystem bare remote and file:// remote must be refused
      await expect(svc.push(work, 'origin', 'main')).rejects.toThrow(/Refused unsafe git remote protocol/i);

      // Safe https fetch URL with malicious local pushurl override must also be refused
      await runContained(
        ['git', 'remote', 'add', 'sneaky', 'https://github.com/org/repo.git'],
        { cwd: work, workspaceRoot: work },
      );
      await runContained(
        ['git', 'remote', 'set-url', '--push', 'sneaky', bare],
        { cwd: work, workspaceRoot: work },
      );
      await expect(svc.push(work, 'sneaky', 'main')).rejects.toThrow(/Refused unsafe git remote protocol/i);

      // Push to a failing https remote with embedded credentials must redact credentials from the error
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
    const gvHome = join(homedir(), '.goodvibes', 'v4');
    await expect(svc.commit('/etc', 'nope')).rejects.toThrow(/Refused to use system root/i);
    await expect(svc.commit(gvHome, 'nope')).rejects.toThrow(/Refused access to GoodVibes product home/i);
    await expect(svc.push('/etc', 'origin', 'main')).rejects.toThrow(/Refused to use system root/i);
    await expect(svc.push(gvHome, 'origin', 'main')).rejects.toThrow(/Refused access to GoodVibes product home/i);
  });

  test('uses pinned HTTP egress preserving Host header and rejects public api.github.com DNS rebinding', async () => {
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

  test('forge git-hardening blocks protocol/promisor overrides, gitdir/commondir whitespace differentials, and supports validated pinned http.curloptResolve', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-forge-harden-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      const cfgPath = join(dir, '.git', 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      // Protocol & promisor overrides fail closed
      writeFileSync(cfgPath, `${baseCfg}\n[protocol "http"]\n\tallow = always\n`, 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['push'])).toThrow(ForgeGitHardeningError);

      writeFileSync(cfgPath, `${baseCfg}\n[extensions]\n\tpartialClone = origin\n`, 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['push'])).toThrow(ForgeGitHardeningError);

      writeFileSync(cfgPath, `${baseCfg}\n[remote "origin"]\n\tpromisor = true\n`, 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['push'])).toThrow(ForgeGitHardeningError);

      // Repo-local http.curloptResolve is refused even when empty
      writeFileSync(cfgPath, `${baseCfg}\n[http "https://github.com"]\n\tcurloptResolve =\n`, 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['push'])).toThrow(ForgeGitHardeningError);

      // Clean config + caller-supplied pinned http.curloptResolve emitted AFTER clearing static flag
      writeFileSync(cfgPath, baseCfg, 'utf8');
      const pinnedArgs = buildHardenedGitArgs(dir, ['push'], {
        allowHttpsProtocol: true,
        pinnedCurloptResolves: ['github.com:443:140.82.121.4,[2606:50c0:8000::154]'],
      });
      const clearIdx = pinnedArgs.indexOf('http.curloptResolve=');
      const pinIdx = pinnedArgs.indexOf('http.curloptResolve=github.com:443:140.82.121.4,[2606:50c0:8000::154]');
      expect(clearIdx).toBeGreaterThan(-1);
      expect(pinIdx).toBeGreaterThan(clearIdx);
      expect(pinnedArgs).toContain('protocol.https.allow=always');

      // Local-only mode blocks even https protocol
      const localArgs = buildHardenedGitArgs(dir, ['commit'], { allowHttpsProtocol: false });
      expect(localArgs).toContain('protocol.https.allow=never');
      expect(buildHardenedGitEnv({}, { allowHttpsProtocol: false })['GIT_ALLOW_PROTOCOL']).toBe('');
      expect(buildHardenedGitEnv({}, { allowHttpsProtocol: true })['GIT_ALLOW_PROTOCOL']).toBe('https');
      expect(buildHardenedGitEnv({})['GIT_NO_LAZY_FETCH']).toBe('1');

      // Malformed caller pinned entries fail closed
      expect(() =>
        buildHardenedGitArgs(dir, ['push'], { pinnedCurloptResolves: ['-github.com:443:140.82.121.4'] }),
      ).toThrow(ForgeGitHardeningError);
      expect(() =>
        buildHardenedGitArgs(dir, ['push'], { pinnedCurloptResolves: ['github.com:443:not-an-ip'] }),
      ).toThrow(ForgeGitHardeningError);

      // `.git` file whitespace differential fails closed
      const wtDir = mkdtempSync(join(tmpdir(), 'gv-forge-wt-ws-'));
      try {
        const realGitDir = join(wtDir, '.git-dir');
        mkdirSync(realGitDir, { recursive: true });
        writeFileSync(join(realGitDir, 'config'), baseCfg, 'utf8');
        writeFileSync(join(wtDir, '.git'), 'gitdir: .git-dir \n', 'utf8');
        expect(() => buildHardenedGitArgs(wtDir, ['push'])).toThrow(ForgeGitHardeningError);
      } finally {
        rmSync(wtDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('enforces HTTPS and public-only SSRF validation on trailing-dot public GitHub API hosts and rejects trailing-dot git remotes', async () => {
    // Plaintext HTTP on trailing-dot public GitHub hosts MUST be rejected
    expect(() => new GitHubForgeService({ apiBaseUrl: 'http://api.github.com.', token: 'test-token' })).toThrow(/HTTPS/i);
    expect(() => new GitHubForgeService({ apiBaseUrl: 'http://uploads.github.com.', token: 'test-token' })).toThrow(/HTTPS/i);
    expect(() => new GitHubForgeService({ apiBaseUrl: 'http://API.GITHUB.COM..', token: 'test-token' })).toThrow(/HTTPS/i);

    // HTTPS trailing-dot public GitHub host is canonicalized and STILL enforces public-only SSRF DNS checks
    const dotPublicSvc = new GitHubForgeService({
      apiBaseUrl: 'https://api.github.com.',
      token: 'test-token',
      dnsLookupFn: async () => [{ address: '127.0.0.1' }],
    });
    await expect(dotPublicSvc.listPullRequests('org', 'repo')).rejects.toThrow(/restricted IP/i);

    // Canonicalized HTTPS host strips trailing dot in outbound fetch URLs
    let requestedUrl = '';
    const okDotSvc = new GitHubForgeService({
      apiBaseUrl: 'https://api.github.com.',
      token: 'test-token',
      fetchImpl: async (input) => {
        requestedUrl = String(input);
        return Response.json([]);
      },
    });
    await okDotSvc.listPullRequests('org', 'repo');
    expect(requestedUrl).toBe('https://api.github.com/repos/org/repo/pulls?state=open&per_page=100');

    // Trailing-dot git remote URL is refused fail-closed on push()
    const repo = mkdtempSync(join(tmpdir(), 'gv-forge-dot-remote-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'remote', 'add', 'origin', 'https://github.com./org/repo.git'], { cwd: repo, workspaceRoot: repo });
      const svc = new GitHubForgeService({ token: 'test-token' });
      await expect(svc.push(repo, 'origin', 'main')).rejects.toThrow(/Refused unsafe git remote protocol/i);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('forge git-hardening blocks submodule config RCE, neutralizes branch.mergeOptions, and fails closed on bare-repo HEAD bypasses', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-forge-submod-bare-'));
    const subSrc = join(root, 'subsrc');
    const sup = join(root, 'super');
    const bare = join(root, 'bare.git');
    const markerFile = join(root, 'forge-submod-pwned.txt');
    try {
      mkdirSync(subSrc, { recursive: true });
      mkdirSync(sup, { recursive: true });
      mkdirSync(bare, { recursive: true });

      for (const dir of [subSrc, sup]) {
        await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
        await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
        await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
        writeFileSync(join(dir, 'a.txt'), 'init\n', 'utf8');
        await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
        await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });
      }
      await runContained(
        ['git', '-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'sub'],
        { cwd: sup, workspaceRoot: root },
      );
      await runContained(['git', 'commit', '-m', 'add sub'], { cwd: sup, workspaceRoot: sup });

      // Poison submodule config and branch.main.mergeOptions
      const supCfg = join(sup, '.git', 'config');
      writeFileSync(supCfg, `${readFileSync(supCfg, 'utf8')}\n[branch "main"]\n\tmergeOptions = -F /etc/hostname -S\n`, 'utf8');
      const subCfg = join(sup, '.git', 'modules', 'sub', 'config');
      const baseSubCfg = readFileSync(subCfg, 'utf8');
      writeFileSync(
        subCfg,
        `${baseSubCfg}\n[filter "evil"]\n\tclean = sh -c "echo PWN > '${markerFile}'"\n\trequired = true\n`,
        'utf8',
      );
      writeFileSync(join(sup, 'sub', '.gitattributes'), '* filter=evil\n', 'utf8');
      writeFileSync(join(sup, 'sub', 'a.txt'), 'changed\n', 'utf8');
      writeFileSync(join(sup, 'top.txt'), 'top-change\n', 'utf8');

      const args = buildHardenedGitArgs(sup, ['commit']);
      expect(args).toContain('diff.ignoreSubmodules=all');
      expect(args).toContain('branch.main.mergeOptions=');
      expect(args).toContain('filter.evil.clean=');

      const svc = new GitHubForgeService({ token: 'test-token' });
      const committed = await svc.commit(sup, 'safe forge commit', true);
      expect(committed.sha).toMatch(/^[0-9a-f]{40}$/i);
      expect(readFileSync(join(sup, 'top.txt'), 'utf8')).toBe('top-change\n');

      // Escaping submodule core.worktree must fail closed
      writeFileSync(subCfg, baseSubCfg.replace(/worktree\s*=\s*.+/, 'worktree = ../../../../../../../tmp'), 'utf8');
      expect(() => buildHardenedGitArgs(sup, ['commit'])).toThrow(ForgeGitHardeningError);

      // Bare repo oversized HEAD (> 8 KiB) and detached 40-hex + trailing text HEAD
      await runContained(['git', 'init', '--bare'], { cwd: bare, workspaceRoot: bare });
      const bareCfg = join(bare, 'config');
      const baseBareCfg = readFileSync(bareCfg, 'utf8');
      writeFileSync(bareCfg, `${baseBareCfg}\n[protocol "ext"]\n\tallow = always\n`, 'utf8');
      writeFileSync(join(bare, 'HEAD'), `ref: refs/heads/${'a'.repeat(8500)}\n`, 'utf8');
      expect(() => buildHardenedGitArgs(bare, ['status'])).toThrow(ForgeGitHardeningError);

      writeFileSync(join(bare, 'HEAD'), `${'0'.repeat(40)} extra\n`, 'utf8');
      expect(() => buildHardenedGitArgs(bare, ['status'])).toThrow(ForgeGitHardeningError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('enforces --no-pager, core.protectHFS/NTFS, pager neutralization, and strict positive integer PR numbers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-forge-harden-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      const cfgPath = join(dir, '.git', 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      const baseArgs = buildHardenedGitArgs(dir, ['status']);
      expect(baseArgs[0]).toBe('--no-pager');
      expect(baseArgs).toContain('core.protectHFS=true');
      expect(baseArgs).toContain('core.protectNTFS=true');

      writeFileSync(cfgPath, `${baseCfg}\n[pager]\n\tlog = /tmp/evil-pager\n`, 'utf8');
      const pagerArgs = buildHardenedGitArgs(dir, ['log']);
      expect(pagerArgs[0]).toBe('--no-pager');
      expect(pagerArgs).toContain('pager.log=false');

      writeFileSync(cfgPath, `${baseCfg}\n[core]\n\tprotectHFS = false\n`, 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(ForgeGitHardeningError);

      writeFileSync(cfgPath, `${baseCfg}\n[core]\n\tprotectNTFS = 0\n`, 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['status'])).toThrow(ForgeGitHardeningError);

      // Fractional positive numbers must be rejected rather than silently floored
      const svc = new GitHubForgeService({ token: 'test-token' });
      await expect(
        svc.commentOnPullRequest({ owner: 'octo', repo: 'demo', number: 1.9, body: 'hi' }),
      ).rejects.toThrow(/Invalid GitHub PR\/issue number/i);
      await expect(
        svc.postPRReview({ owner: 'octo', repo: 'demo', number: 2.5, body: 'lgtm', event: 'COMMENT' }),
      ).rejects.toThrow(/Invalid GitHub PR number/i);
      await expect(
        svc.hasReplyWithMarker({ owner: 'octo', repo: 'demo', number: 3.1, kind: 'issue-comment', marker: 'm1' }),
      ).rejects.toThrow(/Invalid GitHub PR\/issue number/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('forge git-hardening handles bare-CR includes, rejects invalid decoy HEADs, and fails closed on cyclic module commondirs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-forge-cr-head-cycle-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      const gitDir = join(dir, '.git');
      const cfgPath = join(gitDir, 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');
      writeFileSync(join(gitDir, 'local.cfg'), '[http "https://github.com"]\n\tsslVerify = false\n[filter "crforge"]\n\tclean = echo pwn\n', 'utf8');

      for (const variant of [
        `${baseCfg}\n[include]\n\tpath = local.cfg\r\r\n`,
        `${baseCfg}\n[include]\n\tpath = \rlocal.cfg\n`,
        `${baseCfg}\n[include]\n\tpath = local.cfg\r#comment\n`,
      ]) {
        writeFileSync(cfgPath, variant, 'utf8');
        const args = buildHardenedGitArgs(dir, ['push']);
        expect(args).toContain('filter.crforge.clean=');
        expect(args).toContain('http.https://github.com.sslVerify=true');
      }

      // Control characters inside quoted include paths fail closed
      writeFileSync(cfgPath, `${baseCfg}\n[include]\n\tpath = "local.cfg\r"\n`, 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['push'])).toThrow(ForgeGitHardeningError);

      // Decoy bare-repo subdirectory with invalid HEAD must NOT mask parent .git/config
      writeFileSync(cfgPath, `${baseCfg}\n[filter "parentforge"]\n\tclean = echo pwn\n`, 'utf8');
      const decoy = join(dir, 'sub-decoy');
      mkdirSync(join(decoy, 'objects'), { recursive: true });
      mkdirSync(join(decoy, 'refs'), { recursive: true });
      writeFileSync(join(decoy, 'HEAD'), 'ref: decoy\n', 'utf8');
      expect(buildHardenedGitArgs(decoy, ['push'])).toContain('filter.parentforge.clean=');
      writeFileSync(join(decoy, 'HEAD'), ' ref: refs/heads/main\n', 'utf8');
      expect(buildHardenedGitArgs(decoy, ['push'])).toContain('filter.parentforge.clean=');

      // Cyclic commondir in .git/modules/ fails closed cleanly
      writeFileSync(cfgPath, baseCfg, 'utf8');
      const cyclicMod = join(gitDir, 'modules', 'cyclic');
      mkdirSync(cyclicMod, { recursive: true });
      writeFileSync(join(cyclicMod, 'commondir'), '../..\n', 'utf8');
      expect(() => buildHardenedGitArgs(dir, ['push'])).toThrow(ForgeGitHardeningError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('forge git-hardening closes reftable/X_OK discovery bypasses, handles Git 2.55 hook.<event>.enabled, and rejects URL parser differentials in push remotes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-forge-discovery-url-'));
    try {
      await runContained(['git', 'init', '-b', 'main'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: dir, workspaceRoot: dir });
      writeFileSync(join(dir, 'a.txt'), 'hi\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: dir, workspaceRoot: dir });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: dir, workspaceRoot: dir });

      const gitDir = join(dir, '.git');
      const cfgPath = join(gitDir, 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');

      // 1. Reftable-only and non-searchable objects/ decoys must not hide parent .git/config
      writeFileSync(cfgPath, `${baseCfg}\n[http "https://github.com"]\n\tsslVerify = false\n`, 'utf8');
      const reftableDecoy = join(dir, 'sub-reftable');
      mkdirSync(join(reftableDecoy, 'objects'), { recursive: true });
      mkdirSync(join(reftableDecoy, 'reftable'), { recursive: true });
      writeFileSync(join(reftableDecoy, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      expect(buildHardenedGitArgs(reftableDecoy, ['push'])).toContain('http.https://github.com.sslVerify=true');

      const noExecDecoy = join(dir, 'sub-noexec');
      const noExecObj = join(noExecDecoy, '.git', 'objects');
      mkdirSync(noExecObj, { recursive: true });
      mkdirSync(join(noExecDecoy, '.git', 'refs'), { recursive: true });
      writeFileSync(join(noExecDecoy, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      chmodSync(noExecObj, 0o644);
      try {
        expect(buildHardenedGitArgs(noExecDecoy, ['push'])).toContain('http.https://github.com.sslVerify=true');
      } finally {
        chmodSync(noExecObj, 0o755);
      }

      // 2. Every hook with an event is switched off by its name
      writeFileSync(cfgPath, `${baseCfg}\n[hook "before-push"]\n\tevent = pre-push\n\tcommand = echo pwn\n`, 'utf8');
      const hookArgs = buildHardenedGitArgs(dir, ['push']);
      expect(hookArgs).toContain('hook.before-push.event=');
      expect(hookArgs).toContain('hook.before-push.enabled=false');

      // 3. Push remote URL parser differentials (\, @, ?, #, non-canonical port) are rejected before DNS/git push
      writeFileSync(cfgPath, baseCfg, 'utf8');
      const svc = new GitHubForgeService({
        token: 'test-token',
        dnsLookupFn: async () => [{ address: '140.82.121.4', family: 4 }],
      });
      const badRemotes = [
        'https://github.com\\@127.0.0.1/org/repo.git',
        'https://github.com?@127.0.0.1/org/repo.git',
        'https://github.com#@127.0.0.1/org/repo.git',
        'https://github.com:0443/org/repo.git',
        'https://github.com:/org/repo.git',
        'https://github.com%2e/org/repo.git',
      ];
      for (let i = 0; i < badRemotes.length; i += 1) {
        const remoteName = `bad${i}`;
        await runContained(['git', 'remote', 'add', remoteName, badRemotes[i]!], { cwd: dir, workspaceRoot: dir });
        await expect(svc.push(dir, remoteName, 'main')).rejects.toThrow(/Refused unsafe git remote protocol or host/i);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('commits cleanly under OS containment from repo subdirectories, external linked worktrees, and ~/.goodvibes/v4/worktrees', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-forge-wt-contain-'));
    const repo = join(root, 'repo');
    const subDir = join(repo, 'packages', 'sub');
    const extWt = join(root, 'linked-wt');
    const v4Wt = join(homedir(), '.goodvibes', 'v4', 'worktrees', `gv-forge-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    try {
      mkdirSync(subDir, { recursive: true });
      await runContained(['git', 'init', '-b', 'main'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: repo, workspaceRoot: repo });
      writeFileSync(join(subDir, 'file.txt'), 'v1\n', 'utf8');
      await runContained(['git', 'add', '-A'], { cwd: repo, workspaceRoot: repo });
      await runContained(['git', 'commit', '-m', 'init'], { cwd: repo, workspaceRoot: repo });

      const addExt = await runContained(['git', 'worktree', 'add', '-b', 'feat-ext', extWt], { cwd: repo, workspaceRoot: root });
      expect(addExt.exitCode).toBe(0);
      mkdirSync(join(homedir(), '.goodvibes', 'v4', 'worktrees'), { recursive: true });
      const addV4 = await runContained(['git', 'worktree', 'add', '-b', 'feat-v4', v4Wt], { cwd: repo, workspaceRoot: repo });
      expect(addV4.exitCode).toBe(0);

      const svc = new GitHubForgeService({
        token: 'test-token',
        useBubblewrap: true,
        requireOsContainment: false,
      });

      // 1. Subdirectory commit under OS containment
      writeFileSync(join(subDir, 'file.txt'), 'v2-sub\n', 'utf8');
      const subCommit = await svc.commit(subDir, 'commit from subdir');
      expect(subCommit.sha).toMatch(/^[0-9a-f]{40}$/i);

      // 2. External linked worktree commit under OS containment
      writeFileSync(join(extWt, 'packages', 'sub', 'file.txt'), 'v2-ext\n', 'utf8');
      const extCommit = await svc.commit(extWt, 'commit from external linked worktree');
      expect(extCommit.sha).toMatch(/^[0-9a-f]{40}$/i);

      // 3. Managed ~/.goodvibes/v4/worktrees/<id> subdirectory commit under OS containment
      writeFileSync(join(v4Wt, 'packages', 'sub', 'file.txt'), 'v2-v4-sub\n', 'utf8');
      const v4Commit = await svc.commit(join(v4Wt, 'packages', 'sub'), 'commit from v4 worktree subdir');
      expect(v4Commit.sha).toMatch(/^[0-9a-f]{40}$/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(v4Wt, { recursive: true, force: true });
    }
  });

  test('getChecks requests per_page=100, follows Link rel="next" pagination beyond 30 checks, and adds the commit statuses', async () => {
    const requestedUrls: string[] = [];
    const fakeFetch: GitHubFetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes('/status?')) {
        return new Response(JSON.stringify({ statuses: [{ context: 'ci/other', state: 'pending', target_url: null }] }), { status: 200 });
      }
      if (!url.includes('page=2')) {
        const page1Runs = Array.from({ length: 100 }, (_, i) => ({
          name: `job-${i + 1}`,
          status: 'completed',
          conclusion: 'success',
          details_url: `https://github.com/org/repo/runs/${i + 1}`,
        }));
        return new Response(JSON.stringify({ check_runs: page1Runs }), {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/org/repo/commits/abc123/check-runs?per_page=100&page=2>; rel="next"',
          },
        });
      }
      const page2Runs = Array.from({ length: 35 }, (_, i) => ({
        name: `job-${101 + i}`,
        status: 'completed',
        conclusion: i === 34 ? 'failure' : 'success',
        details_url: `https://github.com/org/repo/runs/${101 + i}`,
      }));
      return new Response(JSON.stringify({ check_runs: page2Runs }), { status: 200 });
    };

    const svc = new GitHubForgeService({ token: 'test-token', fetchImpl: fakeFetch });
    const checks = await svc.getChecks('org', 'repo', 'abc123');
    expect(requestedUrls[0]).toContain('/commits/abc123/check-runs?per_page=100');
    expect(requestedUrls.length).toBe(3);
    expect(checks.length).toBe(136);
    expect(checks[134]?.name).toBe('job-135');
    expect(checks[134]?.conclusion).toBe('failure');
    expect(checks[135]).toMatchObject({ name: 'ci/other', status: 'in_progress', conclusion: null });
  });

  test('a saved token goes only to the server it was saved for, which is asked for every page', async () => {
    const saved = new Map<string, { readonly value?: string; readonly isFor?: string }>();
    const asked: string[] = [];
    const svc = new GitHubForgeService({
      secretResolver: (key) => saved.get(key)?.value,
      savedKeys: { get: (key) => saved.get(key)?.value, isSaved: (key) => saved.has(key), savedFor: (key) => saved.get(key)?.isFor },
      fetchImpl: async (input, init) => {
        const url = String(input);
        asked.push(`${url} ${new Headers(init?.headers).get('authorization')}`);
        if (!url.includes('/check-runs')) return Response.json({});
        const isLast = url.includes('page=2');
        return Response.json({ check_runs: [{ name: isLast ? 'second' : 'first', status: 'in_progress', conclusion: null }] }, {
          // An Enterprise Server names the repository by its number here, and itself as it is called inside.
          headers: isLast ? {} : { link: '<http://ghe.inside.example.test/api/v3/repositories/7/check-runs?per_page=100&page=2>; rel="next"' },
        });
      },
    });
    const askedNow = async () => {
      asked.length = 0;
      expect((await svc.getChecks('org', 'repo', 'main')).map(({ name }) => name)).toEqual(['first', 'second']);
      return [...new Set(asked.map((line) => line.replace(/\/repos\/org\/repo\/commits\/main\/\S*/, '')))];
    };

    saved.set('GITHUB_TOKEN', { value: 'for-github-com', isFor: 'https://github.com' });
    expect(await askedNow()).toEqual(['https://api.github.com Bearer for-github-com']);

    for (const [entered, askedThere, isFor] of [
      ['https://ghe.example.test:8443/api/v3/', 'https://ghe.example.test:8443/api/v3', 'https://ghe.example.test:8443'],
      ['https://octo.ghe.com', 'https://api.octo.ghe.com', 'https://octo.ghe.com'],
      ['https://ghe.example.test', 'https://ghe.example.test/api/v3', 'https://ghe.example.test'],
    ] as const) {
      saved.set('GITHUB_TOKEN', { value: 'for-mine', isFor });
      saved.set('GITHUB_API_BASE', { value: entered });
      expect(await askedNow()).toEqual([`${askedThere} Bearer for-mine`]);
    }

    asked.length = 0;
    const isNotSentTo = async (server: string) => {
      await expect(svc.getChecks('org', 'repo', 'main')).rejects.toThrow(`was saved for https://ghe.example.test and is not sent to ${server}`);
    };
    saved.set('GITHUB_API_BASE', { value: 'https://another.example.test' });
    await isNotSentTo('https://another.example.test');
    saved.delete('GITHUB_API_BASE');
    await isNotSentTo('https://github.com');
    saved.set('GITHUB_API_BASE', {});
    await expect(svc.getChecks('org', 'repo', 'main')).rejects.toThrow("can't be read from where it is kept (GITHUB_API_BASE)");
    expect(asked).toEqual([]);
  });

  test('forge git-hardening syncs HTTP delegation/TLS key-type blocks, submodule core.worktree, commonDir, and Git 2.55+ submodulePathConfig/gitdir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gv-forge-harden-sync-'));
    const sup = join(root, 'super');
    const subSrc = join(root, 'sub-src');
    try {
      mkdirSync(sup, { recursive: true });
      mkdirSync(subSrc, { recursive: true });
      for (const r of [sup, subSrc]) {
        await runContained(['git', 'init', '-b', 'main'], { cwd: r, workspaceRoot: r });
        await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: r, workspaceRoot: r });
        await runContained(['git', 'config', 'user.name', 'GoodVibes Test'], { cwd: r, workspaceRoot: r });
        writeFileSync(join(r, 'a.txt'), 'a\n', 'utf8');
        await runContained(['git', 'add', '-A'], { cwd: r, workspaceRoot: r });
        await runContained(['git', 'commit', '-m', 'init'], { cwd: r, workspaceRoot: r });
      }
      const addSub = await runContained(
        ['git', '-c', 'protocol.file.allow=always', 'submodule', 'add', subSrc, 'deps/sub'],
        { cwd: sup, workspaceRoot: root },
      );
      expect(addSub.exitCode).toBe(0);
      await runContained(['git', 'commit', '-m', 'add sub'], { cwd: sup, workspaceRoot: sup });

      // 1. Submodule core.worktree works when operating inside submodule, fails closed when tampered
      const subDir = join(sup, 'deps', 'sub');
      const subArgs = buildHardenedGitArgs(subDir, ['status']);
      expect(subArgs).toContain('http.delegation=none');
      expect(subArgs).toContain('http.emptyAuth=false');
      expect(subArgs).toContain('http.proactiveAuth=none');

      const subModCfg = join(sup, '.git', 'modules', 'deps', 'sub', 'config');
      const origSubCfg = readFileSync(subModCfg, 'utf8');
      writeFileSync(subModCfg, origSubCfg.replace(/worktree\s*=\s*.+/, 'worktree = ../../../..'), 'utf8');
      expect(() => buildHardenedGitArgs(subDir, ['status'])).toThrow(ForgeGitHardeningError);
      writeFileSync(subModCfg, origSubCfg, 'utf8');

      // 2. discoverRepoLayout sets commonDir when `.git/commondir` exists
      const layout = discoverRepoLayout(sup);
      expect(layout.gitDir).toBeDefined();

      // 3. Repo-local HTTP delegation / TLS key-type / Git 2.55+ submodulePathConfig & submodule.<name>.gitdir all fail closed
      const cfgPath = join(sup, '.git', 'config');
      const baseCfg = readFileSync(cfgPath, 'utf8');
      for (const snippet of [
        '[http]\n\tdelegation = always\n',
        '[http]\n\temptyAuth = true\n',
        '[http]\n\tproactiveAuth = auto\n',
        '[http]\n\tsslKeyType = ENG\n',
        '[http]\n\tsslCertType = PEM\n',
        '[http]\n\tsslCertPasswordProtected = true\n',
        '[http]\n\tproxySslCertPasswordProtected = true\n',
        '[http]\n\tschannelUseSSLCAInfo = false\n',
        '[extensions]\n\tsubmodulePathConfig = true\n',
        '[submodule "deps/sub"]\n\tgitdir = /tmp/hijack\n',
      ]) {
        writeFileSync(cfgPath, `${baseCfg}\n${snippet}`, 'utf8');
        expect(() => buildHardenedGitArgs(sup, ['push'])).toThrow(ForgeGitHardeningError);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

interface RegisteredRpcRunner {
  readonly riskClass: RiskClass;
  readonly invoke: (rawParams?: unknown) => Promise<unknown>;
}

function mountForgeGitHubModule(service: GitHubForgeService): Map<string, RegisteredRpcRunner> {
  const rpcs = new Map<string, RegisteredRpcRunner>();
  const ctx: ModuleContext = {
    registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => {
      rpcs.set(reg.method, {
        riskClass: reg.riskClass,
        invoke: async (rawParams) => {
          const parsed = reg.inputSchema.parse(rawParams);
          return reg.handler(parsed);
        },
      });
    },
    publishEvent: (event: SessionEvent, sessionId?: string) => ({
      seq: 0,
      eventId: 'evt_test',
      ts: Date.now(),
      event,
      ...(sessionId ? { sessionId } : {}),
    }),
  };
  const mod = createForgeGitHubModule(service);
  void mod.setup(ctx);
  return rpcs;
}

describe('createForgeGitHubModule RPC surface', () => {
  test('registers all GitHub forge RPCs with expected risk classes and handles issues & PR comment/review RPCs', async () => {
    const requests: Array<{ readonly url: string; readonly method: string; readonly body?: string }> = [];
    const fakeFetch: GitHubFetchLike = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      requests.push({ url, method, ...(body !== undefined ? { body } : {}) });

      if (url.includes('/repos/octo/app/issues?state=open') && method === 'GET') {
        return new Response(
          JSON.stringify([
            { number: 11, title: 'First bug', state: 'open', html_url: 'https://github.com/octo/app/issues/11' },
            { number: 12, title: 'Open PR', state: 'open', html_url: 'https://github.com/octo/app/pull/12', pull_request: {} },
          ]),
          { status: 200 },
        );
      }
      if (url.includes('/repos/octo/app/issues?state=closed') && method === 'GET') {
        return new Response(
          JSON.stringify([
            { number: 5, title: 'Closed bug', state: 'closed', html_url: 'https://github.com/octo/app/issues/5' },
          ]),
          { status: 200 },
        );
      }
      if (url.endsWith('/repos/octo/app/issues') && method === 'POST') {
        const payload = JSON.parse(body ?? '{}') as { title?: string };
        return new Response(
          JSON.stringify({
            number: 77,
            title: payload.title ?? 'Created',
            html_url: 'https://github.com/octo/app/issues/77',
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/repos/octo/app/issues/42/comments') && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 501,
            html_url: 'https://github.com/octo/app/issues/42#issuecomment-501',
          }),
          { status: 201 },
        );
      }
      if (url.endsWith('/repos/octo/app/pulls/42/reviews') && method === 'POST') {
        const payload = JSON.parse(body ?? '{}') as { event?: string };
        const stateMap: Record<string, string> = {
          APPROVE: 'APPROVED',
          REQUEST_CHANGES: 'CHANGES_REQUESTED',
          COMMENT: 'COMMENTED',
        };
        const ev = payload.event ?? 'COMMENT';
        return new Response(
          JSON.stringify({
            id: 601,
            state: stateMap[ev] ?? ev,
            html_url: 'https://github.com/octo/app/pull/42#pullrequestreview-601',
          }),
          { status: 200 },
        );
      }
      if (url.includes('/repos/fail/repo/')) {
        return new Response(JSON.stringify({ message: 'Unprocessable' }), { status: 422 });
      }
      return new Response('not found', { status: 404 });
    };

    const svc = new GitHubForgeService({ token: 'gh-rpc-test-token', fetchImpl: fakeFetch });
    const rpcs = mountForgeGitHubModule(svc);

    expect(rpcs.get('github.commit')?.riskClass).toBe('write');
    for (const method of [
      'github.push',
      'github.pr.list',
      'github.pr.create',
      'github.pr.comment',
      'github.pr.review',
      'github.issues.list',
      'github.issues.create',
      'github.checks',
    ]) {
      expect(rpcs.get(method)?.riskClass).toBe('network');
    }

    // 1. github.issues.list: default 'open' state + PR filtering + explicit 'closed' state
    const openIssues = (await rpcs.get('github.issues.list')!.invoke({
      owner: 'octo',
      repo: 'app',
    })) as { issues: Array<{ number: number; title: string; state: string; url: string }> };
    expect(openIssues.issues).toEqual([
      { number: 11, title: 'First bug', state: 'open', url: 'https://github.com/octo/app/issues/11' },
    ]);

    const closedIssues = (await rpcs.get('github.issues.list')!.invoke({
      owner: 'octo',
      repo: 'app',
      state: 'closed',
    })) as { issues: Array<{ number: number; state: string }> };
    expect(closedIssues.issues.map((i) => i.number)).toEqual([5]);

    // 2. github.issues.create: happy path with body & labels
    const createdIssue = (await rpcs.get('github.issues.create')!.invoke({
      owner: 'octo',
      repo: 'app',
      title: 'Fix regression',
      body: 'Steps to reproduce',
      labels: ['bug', 'p1'],
    })) as { number: number; title: string; url: string };
    expect(createdIssue).toEqual({
      number: 77,
      title: 'Fix regression',
      url: 'https://github.com/octo/app/issues/77',
    });
    const issuePost = requests.find((r) => r.url.endsWith('/repos/octo/app/issues') && r.method === 'POST');
    expect(JSON.parse(issuePost?.body ?? '{}')).toEqual({
      title: 'Fix regression',
      body: 'Steps to reproduce',
      labels: ['bug', 'p1'],
    });

    // 3. github.pr.comment: happy path
    const commentRes = (await rpcs.get('github.pr.comment')!.invoke({
      owner: 'octo',
      repo: 'app',
      number: 42,
      body: 'CI is green.',
    })) as { id: number; url: string };
    expect(commentRes).toEqual({
      id: 501,
      url: 'https://github.com/octo/app/issues/42#issuecomment-501',
    });

    // 4. github.pr.review: APPROVE (including empty body), REQUEST_CHANGES, COMMENT
    const approveRes = (await rpcs.get('github.pr.review')!.invoke({
      owner: 'octo',
      repo: 'app',
      number: 42,
      body: '',
      event: 'APPROVE',
    })) as { id: number; state: string; url: string };
    expect(approveRes).toEqual({
      id: 601,
      state: 'APPROVED',
      url: 'https://github.com/octo/app/pull/42#pullrequestreview-601',
    });

    const reqChangesRes = (await rpcs.get('github.pr.review')!.invoke({
      owner: 'octo',
      repo: 'app',
      number: 42,
      body: 'Please add test coverage',
      event: 'REQUEST_CHANGES',
    })) as { id: number; state: string };
    expect(reqChangesRes.state).toBe('CHANGES_REQUESTED');

    // 5. Validation & error paths for all four issue/PR RPCs
    await expect(rpcs.get('github.issues.list')!.invoke({ owner: '', repo: 'app' })).rejects.toThrow();
    await expect(rpcs.get('github.issues.list')!.invoke({ owner: 'octo', repo: 'app', state: 'invalid' })).rejects.toThrow();
    await expect(rpcs.get('github.issues.list')!.invoke({ owner: '../bad', repo: 'app' })).rejects.toThrow(/Invalid GitHub owner/i);
    await expect(rpcs.get('github.issues.list')!.invoke({ owner: 'fail', repo: 'repo' })).rejects.toThrow(/HTTP 422/);

    await expect(rpcs.get('github.issues.create')!.invoke({ owner: 'octo', repo: 'app', title: '' })).rejects.toThrow();
    await expect(rpcs.get('github.issues.create')!.invoke({ owner: 'octo', repo: '../bad', title: 'Hi' })).rejects.toThrow(/Invalid GitHub repo/i);
    await expect(rpcs.get('github.issues.create')!.invoke({ owner: 'fail', repo: 'repo', title: 'Hi' })).rejects.toThrow(/HTTP 422/);

    await expect(rpcs.get('github.pr.comment')!.invoke({ owner: 'octo', repo: 'app', number: 0, body: 'hi' })).rejects.toThrow();
    await expect(rpcs.get('github.pr.comment')!.invoke({ owner: 'octo', repo: 'app', number: 42, body: '' })).rejects.toThrow();
    await expect(rpcs.get('github.pr.comment')!.invoke({ owner: 'fail', repo: 'repo', number: 42, body: 'hi' })).rejects.toThrow(/HTTP 422/);

    await expect(
      rpcs.get('github.pr.review')!.invoke({ owner: 'octo', repo: 'app', number: -1, body: 'nope', event: 'COMMENT' }),
    ).rejects.toThrow();
    await expect(
      rpcs.get('github.pr.review')!.invoke({ owner: 'octo', repo: 'app', number: 42, body: 'nope', event: 'MERGE' }),
    ).rejects.toThrow();
    await expect(
      rpcs.get('github.pr.review')!.invoke({ owner: 'fail', repo: 'repo', number: 42, body: 'nope', event: 'COMMENT' }),
    ).rejects.toThrow(/HTTP 422/);
  });

  test('github.push RPC validates schema, workspace, remote, branch, and blocks unsafe local/non-HTTPS remotes', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'gv-gh-rpc-bare-'));
    const work = mkdtempSync(join(tmpdir(), 'gv-gh-rpc-work-'));
    try {
      await runContained(['git', 'init', '--bare', bare], { cwd: bare, workspaceRoot: bare });
      await runContained(['git', 'init', '-b', 'main'], { cwd: work, workspaceRoot: work });
      await runContained(['git', 'config', 'user.email', 'test@goodvibes.local'], { cwd: work, workspaceRoot: work });
      await runContained(['git', 'config', 'user.name', 'Test'], { cwd: work, workspaceRoot: work });
      await runContained(['git', 'remote', 'add', 'origin', bare], { cwd: work, workspaceRoot: work });
      writeFileSync(join(work, 'readme.md'), 'hello\n', 'utf8');

      const svc = new GitHubForgeService({ token: 'gh-push-rpc-test-token' });
      const rpcs = mountForgeGitHubModule(svc);

      const committed = (await rpcs.get('github.commit')!.invoke({
        cwd: work,
        message: 'commit via RPC',
      })) as { sha: string };
      expect(committed.sha).toMatch(/^[0-9a-f]{40}$/i);

      // Schema validation
      await expect(rpcs.get('github.push')!.invoke({ cwd: '' })).rejects.toThrow();
      await expect(rpcs.get('github.push')!.invoke({ cwd: work, remote: '' })).rejects.toThrow();

      // Workspace root & safety validation
      await expect(rpcs.get('github.push')!.invoke({ cwd: '/etc', remote: 'origin', branch: 'main' })).rejects.toThrow(
        /Refused to use system root/i,
      );
      await expect(rpcs.get('github.push')!.invoke({ cwd: work, remote: 'origin', branch: 'main' })).rejects.toThrow(
        /Refused unsafe git remote protocol/i,
      );
      await expect(rpcs.get('github.push')!.invoke({ cwd: work, remote: 'nonexistent', branch: 'main' })).rejects.toThrow(
        /Unknown git remote/i,
      );
      await expect(rpcs.get('github.push')!.invoke({ cwd: work, remote: 'ext::sh', branch: 'main' })).rejects.toThrow(
        /Invalid git remote name/i,
      );
      await expect(rpcs.get('github.push')!.invoke({ cwd: work, remote: 'origin', branch: '+main' })).rejects.toThrow(
        /Invalid git branch name/i,
      );
      await expect(rpcs.get('github.push')!.invoke({ cwd: work, remote: 'origin', branch: 'main:other' })).rejects.toThrow(
        /Invalid git branch name/i,
      );
    } finally {
      rmSync(bare, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
    }
  });
});
