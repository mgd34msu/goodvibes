import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, ModuleToolRegistration, SecretChanges } from '@goodvibes/contracts';
import {
  BitbucketForgeService,
  createBitbucketForgeModule,
  verifyBitbucketWebhookSignature,
  type BitbucketFetchLike,
} from './index.ts';

function makeHarness() {
  const handlers = new Map<string, (raw: unknown) => Promise<unknown>>();
  const tools = new Map<string, ModuleToolRegistration>();
  const ctx: ModuleContext = {
    registerRpc(reg) {
      handlers.set(reg.method, async (raw: unknown) => reg.handler(reg.inputSchema.parse(raw)));
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    publishEvent(event, sessionId): EventEnvelope {
      return {
        seq: 1,
        eventId: 'ev_bb_test',
        ts: Date.now(),
        ...(sessionId !== undefined ? { sessionId } : {}),
        event,
      };
    },
  };
  return {
    ctx,
    tools,
    async call(method: string, raw?: unknown): Promise<unknown> {
      const fn = handlers.get(method);
      if (!fn) throw new Error(`RPC not registered: ${method}`);
      return fn(raw);
    },
  };
}

const storeOf = (vault: Map<string, string>) => ({
  get: (k: string) => vault.get(k),
  setAll: (changes: SecretChanges) => {
    for (const [k, v] of Object.entries(changes)) if (typeof v === 'string') vault.set(k, v);
  },
});

describe('forge-bitbucket', () => {
  test('all registered RPCs and tools succeed with stubbed fetch and vault credentials', async () => {
    const vault = new Map<string, string>();
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const fetchStub: BitbucketFetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization') });
      if (url.includes('/pullrequests') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          id: 14,
          title: 'Add Bitbucket adapter',
          state: 'OPEN',
          links: { html: { href: 'https://bitbucket.org/acme/app/pull-requests/14' } },
          source: { branch: { name: 'feat/bb' } },
          destination: { branch: { name: 'main' } },
          author: { display_name: 'Alice' },
        }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/pullrequests')) {
        return new Response(JSON.stringify({
          values: [{
            id: 7,
            title: 'Fix CI',
            state: 'OPEN',
            links: { html: { href: 'https://bitbucket.org/acme/app/pull-requests/7' } },
            source: { branch: { name: 'fix/ci' } },
            destination: { branch: { name: 'main' } },
            author: { nickname: 'bob' },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/issues')) {
        return new Response(JSON.stringify({
          values: [{
            id: 3,
            title: 'Crash on empty config',
            state: 'open',
            links: { html: { href: 'https://bitbucket.org/acme/app/issues/3' } },
            reporter: { display_name: 'Carol' },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const recordedExposure: Array<{ sid: string; surface: string; origin: string }> = [];
    const service = new BitbucketForgeService(fetchStub, {}, {
      secretStore: storeOf(vault),
      vaultSecretResolver: (k) => vault.get(k),
      hasVaultKey: (k) => vault.has(k),
    });
    const mod = createBitbucketForgeModule(service, {
      exposure: {
        record: (sid, surface, origin) => recordedExposure.push({ sid, surface, origin }),
      },
    });
    const harness = makeHarness();
    await mod.setup(harness.ctx);

    // bitbucket.configure writes the vault keys
    const cfg = await harness.call('bitbucket.configure', {
      token: 'bb-synthetic-token-001',
      webhookSecret: 'bb-synthetic-webhook-secret-001',
    });
    expect(cfg).toEqual({ configuredToken: true, configuredWebhookSecret: true });
    expect(vault.get('BITBUCKET_TOKEN')).toBe('bb-synthetic-token-001');
    expect(vault.get('BITBUCKET_WEBHOOK_SECRET')).toBe('bb-synthetic-webhook-secret-001');

    // bitbucket.prs.list
    const prsRes = await harness.call('bitbucket.prs.list', {
      workspace: 'acme',
      repoSlug: 'app',
      sessionId: 'sess_1',
    }) as { pullRequests: Array<{ id: number; title: string }> };
    expect(prsRes.pullRequests).toHaveLength(1);
    expect(prsRes.pullRequests[0]?.id).toBe(7);
    expect(calls[0]?.auth).toBe('Bearer bb-synthetic-token-001');
    expect(recordedExposure.some((e) => e.sid === 'sess_1' && e.surface === 'bitbucket')).toBe(true);

    // bitbucket.prs.create
    const created = await harness.call('bitbucket.prs.create', {
      workspace: 'acme',
      repoSlug: 'app',
      title: 'Add Bitbucket adapter',
      sourceBranch: 'feat/bb',
      targetBranch: 'main',
    }) as { id: number; title: string };
    expect(created.id).toBe(14);

    // bitbucket.issues.list
    const issuesRes = await harness.call('bitbucket.issues.list', {
      workspace: 'acme',
      repoSlug: 'app',
    }) as { issues: Array<{ id: number; title: string }> };
    expect(issuesRes.issues).toHaveLength(1);
    expect(issuesRes.issues[0]?.title).toBe('Crash on empty config');

    // bitbucket.webhooks.verify
    const payload = JSON.stringify({ event: 'pullrequest:created' });
    const goodSig = `sha256=${createHmac('sha256', 'bb-synthetic-webhook-secret-001').update(payload).digest('hex')}`;
    expect(await harness.call('bitbucket.webhooks.verify', { rawBody: payload, signatureHeader: goodSig })).toEqual({ valid: true });
    expect(await harness.call('bitbucket.webhooks.verify', { rawBody: payload, signatureHeader: 'sha256=deadbeef' })).toEqual({ valid: false });
    expect(await harness.call('bitbucket.webhooks.verify', { rawBody: `${payload}tampered`, signatureHeader: goodSig })).toEqual({ valid: false });

    // tools
    const prTool = harness.tools.get('bitbucket_prs');
    expect(prTool).toBeDefined();
    const prToolOut = await prTool!.execute({ workspace: 'acme', repoSlug: 'app' }, {
      cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_tool',
    });
    expect(prToolOut.output).toContain('#7');

    const issueTool = harness.tools.get('bitbucket_issues');
    expect(issueTool).toBeDefined();
    const issueToolOut = await issueTool!.execute({ workspace: 'acme', repoSlug: 'app' }, {
      cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_tool',
    });
    expect(issueToolOut.output).toContain('#3');
  });

  test('SSRF refusal blocks metadata/cleartext public HTTP/redirect/invalid slugs', async () => {
    const metadataSvc = new BitbucketForgeService(
      async () => new Response('{}', { status: 200 }),
      { BITBUCKET_TOKEN: 'bb-synthetic-token-002', BITBUCKET_API_BASE: 'http://169.254.169.254/latest' },
    );
    await expect(metadataSvc.listPullRequests('acme', 'app')).rejects.toThrow(/metadata|restricted|blocked/i);

    const publicHttpSvc = new BitbucketForgeService(
      async () => new Response('{}', { status: 200 }),
      { BITBUCKET_TOKEN: 'bb-synthetic-token-002', BITBUCKET_API_BASE: 'http://93.184.216.34/2.0' },
    );
    await expect(publicHttpSvc.listPullRequests('acme', 'app')).rejects.toThrow('is not sent to 93.184.216.34 without encryption');

    const redirectSvc = new BitbucketForgeService(
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
      { BITBUCKET_TOKEN: 'bb-synthetic-token-002' },
    );
    await expect(redirectSvc.listPullRequests('acme', 'app')).rejects.toThrow('leads on to another address (HTTP 302)');

    // Path traversal in workspace/repoSlug rejected
    await expect(redirectSvc.listPullRequests('..', 'app')).rejects.toThrow("can't be the workspace at Bitbucket");

    // Direct helper signature edge cases
    expect(verifyBitbucketWebhookSignature('secret', 'body', 'sha1=abc')).toBe(false);
    expect(verifyBitbucketWebhookSignature('', 'body', 'sha256=00')).toBe(false);
  });

  test('persists BITBUCKET_API_BASE across restarts, fails closed on unresolvable vault apiBase, and never falls back to raw secretStore when vaultSecretResolver is provided', async () => {
    const vault = new Map<string, string>();
    const secretStore = storeOf(vault);
    const hitUrls: string[] = [];
    const fetchStub = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      hitUrls.push(url);
      return Response.json({ values: [] });
    };

    const svc1 = new BitbucketForgeService(fetchStub, {}, { secretStore });
    svc1.configure({
      token: 'bb-selfhosted-tok-001',
      apiBase: 'https://bb.internal.example/rest/2.0',
    });
    expect(vault.get('BITBUCKET_API_BASE')).toBe('https://bb.internal.example/rest/2.0');

    // Fresh instance (simulating daemon restart) reads BITBUCKET_API_BASE from vault, NEVER api.bitbucket.org
    const svc2 = new BitbucketForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: (k) => vault.has(k),
      vaultSecretResolver: (k) => vault.get(k),
    });
    await svc2.listPullRequests('acme', 'app');
    expect(hitUrls).toHaveLength(1);
    expect(hitUrls[0]).toStartWith('https://bb.internal.example/rest/2.0/repositories/acme/app/pullrequests');

    // Vault has BITBUCKET_API_BASE key but external secret resolver fails -> MUST fail closed (zero requests)
    const svcBrokenBase = new BitbucketForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: (k) => vault.has(k),
      vaultSecretResolver: (k) => (k === 'BITBUCKET_API_BASE' ? undefined : vault.get(k)),
    });
    await expect(svcBrokenBase.listPullRequests('acme', 'app')).rejects.toThrow("can't be read from where it is kept (BITBUCKET_API_BASE)");
    expect(hitUrls).toHaveLength(1);

    // When vaultSecretResolver is provided and returns undefined for token, MUST NOT fall back to raw secretStore.get()
    const svcBlockedToken = new BitbucketForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: () => false,
      vaultSecretResolver: () => undefined,
    });
    await expect(svcBlockedToken.listPullRequests('acme', 'app')).rejects.toThrow('is not entered yet (BITBUCKET_TOKEN)');
  });

  test('a Data Center is asked by its own paths for every page, and only with the token that was entered for it', async () => {
    const vault = new Map<string, string>();
    let isFor = 'https://bitbucket.org';
    const asked: string[] = [];
    const svc = new BitbucketForgeService(async (input, init) => {
      const url = new URL(String(input));
      asked.push(`${url} ${new Headers(init?.headers).get('authorization')}`);
      const start = Number(url.searchParams.get('start') ?? 0);
      if (url.pathname.endsWith('/commits')) return Response.json({ values: [{ id: 'c'.repeat(40) }], isLastPage: false, nextPageStart: 1 });
      if (url.pathname.includes('/build-status/')) return Response.json({ values: [{ key: 'one', state: 'SUCCESSFUL' }, { key: 'two', state: 'CANCELLED' }], isLastPage: true });
      return Response.json({ values: [{ id: 2 - start, title: 'One', state: 'OPEN' }], isLastPage: start > 0, nextPageStart: start > 0 ? null : 1 });
    }, {}, { secretStore: storeOf(vault), savedFor: () => isFor });

    svc.configure({ token: 'for-bitbucket-org' });
    svc.configure({ apiBase: 'https://bb.example.test' });
    await expect(svc.listPullRequests('~me', 'app')).rejects.toThrow('was saved for https://bitbucket.org and is not sent to https://bb.example.test');
    expect(asked).toEqual([]);

    svc.configure({ token: 'for-mine', apiBase: 'https://bb.example.test/tools/' });
    isFor = 'https://bb.example.test';
    expect((await svc.listPullRequests('~me', 'app')).map(({ id }) => id)).toEqual([2, 1]);
    expect(await svc.getChecks('KEY', 'app')).toEqual([{ name: 'one', state: 'success' }, { name: 'two', state: 'cancelled' }]);
    const before = asked.length;
    await expect(svc.listIssues('KEY', 'app')).rejects.toMatchObject({ code: 'NOT_ON_THIS_SERVER' });
    expect(asked).toHaveLength(before);
    expect(asked).toEqual([
      '/rest/api/1.0/projects/~me/repos/app/pull-requests?state=OPEN&limit=50',
      '/rest/api/1.0/projects/~me/repos/app/pull-requests?start=1&state=OPEN&limit=50',
      '/rest/api/1.0/projects/KEY/repos/app/commits?limit=1',
      `/rest/build-status/1.0/commits/${'c'.repeat(40)}?limit=100`,
    ].map((path) => `https://bb.example.test/tools${path} Bearer for-mine`));
  });

  test('bitbucket.configure works with and without a session, and tools enforce caller session binding and isKnownSession', async () => {
    const vault = new Map<string, string>();
    const svc = new BitbucketForgeService(
      async () => Response.json({ values: [] }),
      { token: 'bb-tok-guard' },
      {
        secretStore: storeOf(vault),
      },
    );
    const knownSessions = new Set<string>(['sess_clean', 'sess_peer']);
    let callerSession: string | undefined;
    const mod = createBitbucketForgeModule(svc, {
      isNonOwnerSession: (sid) => sid === 'sess_peer',
      isKnownSession: (sid) => knownSessions.has(sid),
      resolveCallerSessionId: () => callerSession,
    });
    const harness = makeHarness();
    await mod.setup(harness.ctx);

    for (const from of [{ sessionId: 'sess_clean' }, {}]) {
      const okCfg = await harness.call('bitbucket.configure', { apiBase: 'https://bb.clean.example/2.0', ...from });
      expect(typeof okCfg === 'object' && okCfg !== null).toBe(true);
    }

    // Tool session mismatch: toolCtx.sessionId cannot shadow resolveCallerSessionId()
    callerSession = 'sess_peer';
    const prsTool = harness.tools.get('bitbucket_prs')!;
    const issuesTool = harness.tools.get('bitbucket_issues')!;
    const prsMismatch = await prsTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_clean' },
    );
    expect(prsMismatch.isError).toBe(true);
    expect(prsMismatch.output).toContain('only act in its own name');

    const issuesMismatch = await issuesTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_clean' },
    );
    expect(issuesMismatch.isError).toBe(true);
    expect(issuesMismatch.output).toContain('only act in its own name');

    // Unknown session rejected by isKnownSession
    callerSession = undefined;
    const prsUnknown = await prsTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_unknown' },
    );
    expect(prsUnknown.isError).toBe(true);
    expect(prsUnknown.output).toContain('closed or no longer exists');

    const issuesUnknown = await issuesTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_unknown' },
    );
    expect(issuesUnknown.isError).toBe(true);
    expect(issuesUnknown.output).toContain('closed or no longer exists');
  });
});
