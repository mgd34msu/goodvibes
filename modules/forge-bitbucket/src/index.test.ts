import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, ModuleToolRegistration } from '@goodvibes/contracts';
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

describe('forge-bitbucket', () => {
  test('all registered RPCs and tools succeed with stubbed fetch and vault credentials', async () => {
    const vault = new Map<string, { value: string; scope?: string | undefined }>();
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
      secretStore: {
        get: (k) => vault.get(k)?.value,
        set: (k, v, scope) => { vault.set(k, { value: v, scope }); },
      },
      vaultSecretResolver: (k) => vault.get(k)?.value,
      hasVaultKey: (k) => vault.has(k),
    });
    const mod = createBitbucketForgeModule(service, {
      exposure: {
        record: (sid, surface, origin) => recordedExposure.push({ sid, surface, origin }),
      },
    });
    const harness = makeHarness();
    await mod.setup(harness.ctx);

    // bitbucket.configure writes vault keys with daemon-needed scope
    const cfg = await harness.call('bitbucket.configure', {
      token: 'bb-synthetic-token-001',
      webhookSecret: 'bb-synthetic-webhook-secret-001',
    });
    expect(cfg).toEqual({ configuredToken: true, configuredWebhookSecret: true });
    expect(vault.get('BITBUCKET_TOKEN')).toEqual({ value: 'bb-synthetic-token-001', scope: 'daemon-needed' });
    expect(vault.get('BITBUCKET_WEBHOOK_SECRET')).toEqual({ value: 'bb-synthetic-webhook-secret-001', scope: 'daemon-needed' });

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

  test('SSRF refusal blocks metadata/cleartext public HTTP/redirect/invalid slugs and blocks exposed mutations', async () => {
    const metadataSvc = new BitbucketForgeService(
      async () => new Response('{}', { status: 200 }),
      { BITBUCKET_TOKEN: 'bb-synthetic-token-002', BITBUCKET_API_BASE: 'http://169.254.169.254/latest' },
    );
    await expect(metadataSvc.listPullRequests('acme', 'app')).rejects.toThrow(/metadata|restricted|blocked/i);

    const publicHttpSvc = new BitbucketForgeService(
      async () => new Response('{}', { status: 200 }),
      { BITBUCKET_TOKEN: 'bb-synthetic-token-002', BITBUCKET_API_BASE: 'http://93.184.216.34/2.0' },
    );
    await expect(publicHttpSvc.listPullRequests('acme', 'app')).rejects.toThrow(/cleartext http/i);

    const redirectSvc = new BitbucketForgeService(
      async () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } }),
      { BITBUCKET_TOKEN: 'bb-synthetic-token-002' },
    );
    await expect(redirectSvc.listPullRequests('acme', 'app')).rejects.toThrow(/redirect rejected/i);

    // Path traversal in workspace/repoSlug rejected
    await expect(redirectSvc.listPullRequests('..', 'app')).rejects.toThrow(/Invalid Bitbucket workspace/i);

    // Exposed session refused for PR creation
    const mod = createBitbucketForgeModule(redirectSvc, {
      isSessionExposed: (sid) => sid === 'sess_tainted',
    });
    const harness = makeHarness();
    await mod.setup(harness.ctx);
    await expect(
      harness.call('bitbucket.prs.create', {
        workspace: 'acme',
        repoSlug: 'app',
        title: 'Sneaky PR',
        sourceBranch: 'feat/x',
        targetBranch: 'main',
        sessionId: 'sess_tainted',
      }),
    ).rejects.toThrow(/exposed to untrusted/i);

    // Direct helper signature edge cases
    expect(verifyBitbucketWebhookSignature('secret', 'body', 'sha1=abc')).toBe(false);
    expect(verifyBitbucketWebhookSignature('', 'body', 'sha256=00')).toBe(false);
  });

  test('persists BITBUCKET_API_BASE across restarts, fails closed on unresolvable vault apiBase, and never falls back to raw secretStore when vaultSecretResolver is provided', async () => {
    const vault = new Map<string, { value: string; scope?: string | undefined }>();
    const secretStore = {
      get: (k: string) => vault.get(k)?.value,
      set: (k: string, value: string, scope?: 'daemon-needed' | 'surface-local') => {
        vault.set(k, { value, scope });
      },
    };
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
    expect(vault.get('BITBUCKET_API_BASE')).toEqual({
      value: 'https://bb.internal.example/rest/2.0',
      scope: 'daemon-needed',
    });

    // Fresh instance (simulating daemon restart) reads BITBUCKET_API_BASE from vault, NEVER api.bitbucket.org
    const svc2 = new BitbucketForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: (k) => vault.has(k),
      vaultSecretResolver: (k) => vault.get(k)?.value,
    });
    await svc2.listPullRequests('acme', 'app');
    expect(hitUrls).toHaveLength(1);
    expect(hitUrls[0]).toStartWith('https://bb.internal.example/rest/2.0/repositories/acme/app/pullrequests');

    // Vault has BITBUCKET_API_BASE key but external secret resolver fails -> MUST fail closed (zero requests)
    const svcBrokenBase = new BitbucketForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: (k) => vault.has(k),
      vaultSecretResolver: (k) => (k === 'BITBUCKET_API_BASE' ? undefined : vault.get(k)?.value),
    });
    await expect(svcBrokenBase.listPullRequests('acme', 'app')).rejects.toThrow(/BITBUCKET_API_BASE.*could not be resolved/i);
    expect(hitUrls).toHaveLength(1);

    // When vaultSecretResolver is provided and returns undefined for token, MUST NOT fall back to raw secretStore.get()
    const svcBlockedToken = new BitbucketForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: () => false,
      vaultSecretResolver: () => undefined,
    });
    await expect(svcBlockedToken.listPullRequests('acme', 'app')).rejects.toThrow(/BITBUCKET_TOKEN is not configured/i);
  });

  test('bitbucket.configure enforces exposure guard and tools enforce caller session binding and isKnownSession', async () => {
    const vault = new Map<string, string>();
    const svc = new BitbucketForgeService(
      async () => Response.json({ values: [] }),
      { token: 'bb-tok-guard' },
      {
        secretStore: {
          get: (k) => vault.get(k),
          set: (k, v) => { vault.set(k, v); },
        },
      },
    );
    const exposedSessions = new Set<string>(['sess_exposed']);
    const knownSessions = new Set<string>(['sess_clean', 'sess_exposed', 'sess_peer']);
    let callerSession: string | undefined;
    const mod = createBitbucketForgeModule(svc, {
      isNonOwnerSession: (sid) => sid === 'sess_peer',
      isKnownSession: (sid) => knownSessions.has(sid),
      resolveCallerSessionId: () => callerSession,
      isSessionExposed: (sid) => exposedSessions.has(sid),
      hasAnyExposedSession: () => exposedSessions.size > 0,
    });
    const harness = makeHarness();
    await mod.setup(harness.ctx);

    // Exposed session cannot reconfigure apiBase
    await expect(
      harness.call('bitbucket.configure', { apiBase: 'https://evil.example/2.0', sessionId: 'sess_exposed' }),
    ).rejects.toThrow(/exposed/i);

    // Unattributed configure call fails closed while another session is exposed
    await expect(
      harness.call('bitbucket.configure', { apiBase: 'https://evil.example/2.0' }),
    ).rejects.toThrow(/exposed/i);

    // Verified clean session succeeds
    const okCfg = await harness.call('bitbucket.configure', {
      apiBase: 'https://bb.clean.example/2.0',
      sessionId: 'sess_clean',
    });
    expect(typeof okCfg === 'object' && okCfg !== null).toBe(true);

    // Tool session mismatch: toolCtx.sessionId cannot shadow resolveCallerSessionId()
    callerSession = 'sess_peer';
    const prsTool = harness.tools.get('bitbucket_prs')!;
    const issuesTool = harness.tools.get('bitbucket_issues')!;
    const prsMismatch = await prsTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_clean' },
    );
    expect(prsMismatch.isError).toBe(true);
    expect(prsMismatch.output).toContain('does not match caller session');

    const issuesMismatch = await issuesTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_clean' },
    );
    expect(issuesMismatch.isError).toBe(true);
    expect(issuesMismatch.output).toContain('does not match caller session');

    // Unknown session rejected by isKnownSession
    callerSession = undefined;
    const prsUnknown = await prsTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_unknown' },
    );
    expect(prsUnknown.isError).toBe(true);
    expect(prsUnknown.output).toContain('unknown or closed');

    const issuesUnknown = await issuesTool.execute(
      { workspace: 'acme', repoSlug: 'app' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_unknown' },
    );
    expect(issuesUnknown.isError).toBe(true);
    expect(issuesUnknown.output).toContain('unknown or closed');
  });
});
