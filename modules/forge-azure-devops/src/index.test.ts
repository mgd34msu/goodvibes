import { createHmac } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import type { EventEnvelope, ModuleContext, ModuleToolRegistration } from '@goodvibes/contracts';
import {
  AzureDevOpsForgeService,
  createAzureDevOpsForgeModule,
  verifyAzureDevOpsWebhook,
  type AzureDevOpsFetchLike,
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
        eventId: 'ev_azdo_test',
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

describe('forge-azure-devops', () => {
  test('all registered RPCs and tools succeed with stubbed fetch and vault credentials', async () => {
    const vault = new Map<string, { value: string; scope?: string | undefined }>();
    const calls: Array<{ url: string; method: string; auth: string | null }> = [];
    const fetchStub: AzureDevOpsFetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({ url, method: init?.method ?? 'GET', auth: headers.get('authorization') });
      if (url.includes('/pullrequests') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          pullRequestId: 22,
          title: 'Add AzDO adapter',
          status: 'active',
          url: 'https://dev.azure.com/contoso/core/_git/repo/pullrequest/22',
          sourceRefName: 'refs/heads/feat/azdo',
          targetRefName: 'refs/heads/main',
          createdBy: { displayName: 'Dana' },
        }), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/pullrequests')) {
        return new Response(JSON.stringify({
          value: [{
            pullRequestId: 11,
            title: 'Harden pipeline',
            status: 'active',
            url: 'https://dev.azure.com/contoso/core/_git/repo/pullrequest/11',
            sourceRefName: 'refs/heads/fix/pipe',
            targetRefName: 'refs/heads/main',
            createdBy: { displayName: 'Evan' },
          }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/wit/wiql')) {
        return new Response(JSON.stringify({
          workItems: [{ id: 101 }, { id: 102 }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/wit/workitems')) {
        return new Response(JSON.stringify({
          value: [
            {
              id: 101,
              url: 'https://dev.azure.com/contoso/core/_workitems/edit/101',
              fields: { 'System.Title': 'Migrate runner', 'System.State': 'Active', 'System.WorkItemType': 'Task' },
            },
            {
              id: 102,
              url: 'https://dev.azure.com/contoso/core/_workitems/edit/102',
              fields: { 'System.Title': 'Fix login loop', 'System.State': 'New', 'System.WorkItemType': 'Bug' },
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    };

    const recordedExposure: Array<{ sid: string; surface: string; origin: string }> = [];
    const service = new AzureDevOpsForgeService(fetchStub, {}, {
      secretStore: {
        get: (k) => vault.get(k)?.value,
        set: (k, v, scope) => { vault.set(k, { value: v, scope }); },
      },
      vaultSecretResolver: (k) => vault.get(k)?.value,
      hasVaultKey: (k) => vault.has(k),
    });
    const mod = createAzureDevOpsForgeModule(service, {
      exposure: {
        record: (sid, surface, origin) => recordedExposure.push({ sid, surface, origin }),
      },
    });
    const harness = makeHarness();
    await mod.setup(harness.ctx);

    // azdo.configure stores vault keys with daemon-needed scope
    const cfg = await harness.call('azdo.configure', {
      pat: 'azdo-synthetic-pat-001',
      webhookSecret: 'azdo-synthetic-webhook-secret-001',
    });
    expect(cfg).toEqual({ configuredPat: true, configuredWebhookSecret: true });
    expect(vault.get('AZURE_DEVOPS_PAT')).toEqual({ value: 'azdo-synthetic-pat-001', scope: 'daemon-needed' });
    expect(vault.get('AZURE_DEVOPS_WEBHOOK_SECRET')).toEqual({ value: 'azdo-synthetic-webhook-secret-001', scope: 'daemon-needed' });

    // azdo.prs.list
    const prsRes = await harness.call('azdo.prs.list', {
      organization: 'contoso',
      project: 'core',
      repository: 'repo',
      sessionId: 'sess_az_1',
    }) as { pullRequests: Array<{ pullRequestId: number; title: string }> };
    expect(prsRes.pullRequests).toHaveLength(1);
    expect(prsRes.pullRequests[0]?.pullRequestId).toBe(11);
    expect(calls[0]?.auth).toBe(`Basic ${Buffer.from(':azdo-synthetic-pat-001').toString('base64')}`);
    expect(recordedExposure.some((e) => e.sid === 'sess_az_1' && e.surface === 'azure-devops')).toBe(true);

    // azdo.prs.create
    const created = await harness.call('azdo.prs.create', {
      organization: 'contoso',
      project: 'core',
      repository: 'repo',
      title: 'Add AzDO adapter',
      sourceBranch: 'feat/azdo',
      targetBranch: 'main',
    }) as { pullRequestId: number };
    expect(created.pullRequestId).toBe(22);

    // azdo.workItems.list
    const wiRes = await harness.call('azdo.workItems.list', {
      organization: 'contoso',
      project: 'core',
      state: 'Active',
    }) as { workItems: Array<{ id: number; title: string }> };
    expect(wiRes.workItems).toHaveLength(2);
    expect(wiRes.workItems[0]?.title).toBe('Migrate runner');

    // azdo.webhooks.verify (both HMAC-SHA256 and shared-secret)
    const payload = JSON.stringify({ eventType: 'git.pullrequest.created' });
    const goodSig = `sha256=${createHmac('sha256', 'azdo-synthetic-webhook-secret-001').update(payload).digest('hex')}`;
    expect(await harness.call('azdo.webhooks.verify', { rawBody: payload, signatureHeader: goodSig })).toEqual({ valid: true });
    expect(await harness.call('azdo.webhooks.verify', { rawBody: payload, signatureHeader: 'sha256=0000' })).toEqual({ valid: false });
    expect(await harness.call('azdo.webhooks.verify', { sharedSecretHeader: 'azdo-synthetic-webhook-secret-001' })).toEqual({ valid: true });
    expect(await harness.call('azdo.webhooks.verify', { sharedSecretHeader: 'wrong-secret' })).toEqual({ valid: false });

    // tools
    const prTool = harness.tools.get('azdo_prs');
    expect(prTool).toBeDefined();
    const prToolOut = await prTool!.execute({ organization: 'contoso', project: 'core', repository: 'repo' }, {
      cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_tool',
    });
    expect(prToolOut.output).toContain('#11');

    const wiTool = harness.tools.get('azdo_work_items');
    expect(wiTool).toBeDefined();
    const wiToolOut = await wiTool!.execute({ organization: 'contoso', project: 'core' }, {
      cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_tool',
    });
    expect(wiToolOut.output).toContain('#101');
  });

  test('SSRF refusal blocks metadata/cleartext public HTTP/redirect/invalid segments and blocks exposed mutations', async () => {
    const metadataSvc = new AzureDevOpsForgeService(
      async () => new Response('{}', { status: 200 }),
      { AZURE_DEVOPS_PAT: 'azdo-synthetic-pat-002', AZURE_DEVOPS_API_BASE: 'http://169.254.169.254/latest' },
    );
    await expect(metadataSvc.listPullRequests('contoso', 'core', 'repo')).rejects.toThrow(/metadata|restricted|blocked/i);

    const publicHttpSvc = new AzureDevOpsForgeService(
      async () => new Response('{}', { status: 200 }),
      { AZURE_DEVOPS_PAT: 'azdo-synthetic-pat-002', AZURE_DEVOPS_API_BASE: 'http://93.184.216.34' },
    );
    await expect(publicHttpSvc.listPullRequests('contoso', 'core', 'repo')).rejects.toThrow(/cleartext http/i);

    const redirectSvc = new AzureDevOpsForgeService(
      async () => new Response(null, { status: 301, headers: { location: 'https://evil.example' } }),
      { AZURE_DEVOPS_PAT: 'azdo-synthetic-pat-002' },
    );
    await expect(redirectSvc.listPullRequests('contoso', 'core', 'repo')).rejects.toThrow(/redirect rejected/i);

    await expect(redirectSvc.listPullRequests('../bad', 'core', 'repo')).rejects.toThrow(/Invalid Azure DevOps organization/i);

    const mod = createAzureDevOpsForgeModule(redirectSvc, {
      isSessionExposed: (sid) => sid === 'sess_tainted',
    });
    const harness = makeHarness();
    await mod.setup(harness.ctx);
    await expect(
      harness.call('azdo.prs.create', {
        organization: 'contoso',
        project: 'core',
        repository: 'repo',
        title: 'Blocked PR',
        sourceBranch: 'feat/x',
        targetBranch: 'main',
        sessionId: 'sess_tainted',
      }),
    ).rejects.toThrow(/exposed to untrusted/i);

    expect(verifyAzureDevOpsWebhook({ secret: 'sec', rawBody: 'a', signatureHeader: 'bad' })).toBe(false);
    expect(verifyAzureDevOpsWebhook({ secret: 'sec' })).toBe(false);

    // Empty-body HMAC fallback must fail closed when rawBody is undefined
    const emptyBodyHmac = `sha256=${createHmac('sha256', 'sec').update('', 'utf8').digest('hex')}`;
    expect(verifyAzureDevOpsWebhook({ secret: 'sec', rawBody: undefined, signatureHeader: emptyBodyHmac })).toBe(false);
  });

  test('persists AZURE_DEVOPS_API_BASE across restarts, fails closed on unresolvable vault apiBase, and never falls back to raw secretStore when vaultSecretResolver is provided', async () => {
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
      return Response.json({ value: [] });
    };

    const svc1 = new AzureDevOpsForgeService(fetchStub, {}, { secretStore });
    svc1.configure({
      pat: 'azdo-selfhosted-pat-001',
      apiBase: 'https://tfs.internal.example/DefaultCollection',
    });
    expect(vault.get('AZURE_DEVOPS_API_BASE')).toEqual({
      value: 'https://tfs.internal.example/DefaultCollection',
      scope: 'daemon-needed',
    });

    // Fresh instance (simulating daemon restart) reads AZURE_DEVOPS_API_BASE from vault, NEVER dev.azure.com
    const svc2 = new AzureDevOpsForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: (k) => vault.has(k),
      vaultSecretResolver: (k) => vault.get(k)?.value,
    });
    await svc2.listPullRequests('contoso', 'core', 'repo');
    expect(hitUrls).toHaveLength(1);
    expect(hitUrls[0]).toStartWith('https://tfs.internal.example/DefaultCollection/contoso/core/_apis/git/repositories/repo/pullrequests');

    // Vault has AZURE_DEVOPS_API_BASE key but external secret resolver fails -> MUST fail closed (zero requests)
    const svcBrokenBase = new AzureDevOpsForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: (k) => vault.has(k),
      vaultSecretResolver: (k) => (k === 'AZURE_DEVOPS_API_BASE' ? undefined : vault.get(k)?.value),
    });
    await expect(svcBrokenBase.listPullRequests('contoso', 'core', 'repo')).rejects.toThrow(/AZURE_DEVOPS_API_BASE.*could not be resolved/i);
    expect(hitUrls).toHaveLength(1);

    // When vaultSecretResolver is provided and returns undefined for PAT, MUST NOT fall back to raw secretStore.get()
    const svcBlockedPat = new AzureDevOpsForgeService(fetchStub, {}, {
      secretStore,
      hasVaultKey: () => false,
      vaultSecretResolver: () => undefined,
    });
    await expect(svcBlockedPat.listPullRequests('contoso', 'core', 'repo')).rejects.toThrow(/AZURE_DEVOPS_PAT is not configured/i);
  });

  test('azdo.configure enforces exposure guard and tools enforce caller session binding and isKnownSession', async () => {
    const vault = new Map<string, string>();
    const svc = new AzureDevOpsForgeService(
      async () => Response.json({ value: [], workItems: [] }),
      { pat: 'azdo-pat-guard' },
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
    const mod = createAzureDevOpsForgeModule(svc, {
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
      harness.call('azdo.configure', { apiBase: 'https://evil.example', sessionId: 'sess_exposed' }),
    ).rejects.toThrow(/exposed/i);

    // Unattributed configure call fails closed while another session is exposed
    await expect(
      harness.call('azdo.configure', { apiBase: 'https://evil.example' }),
    ).rejects.toThrow(/exposed/i);

    // Verified clean session succeeds
    const okCfg = await harness.call('azdo.configure', {
      apiBase: 'https://tfs.clean.example',
      sessionId: 'sess_clean',
    });
    expect(typeof okCfg === 'object' && okCfg !== null).toBe(true);

    // Tool session mismatch: toolCtx.sessionId cannot shadow resolveCallerSessionId()
    callerSession = 'sess_peer';
    const prsTool = harness.tools.get('azdo_prs')!;
    const wiTool = harness.tools.get('azdo_work_items')!;
    const prsMismatch = await prsTool.execute(
      { organization: 'contoso', project: 'core', repository: 'repo' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_clean' },
    );
    expect(prsMismatch.isError).toBe(true);
    expect(prsMismatch.output).toContain('does not match caller session');

    const wiMismatch = await wiTool.execute(
      { organization: 'contoso', project: 'core' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_clean' },
    );
    expect(wiMismatch.isError).toBe(true);
    expect(wiMismatch.output).toContain('does not match caller session');

    // Unknown session rejected by isKnownSession
    callerSession = undefined;
    const prsUnknown = await prsTool.execute(
      { organization: 'contoso', project: 'core', repository: 'repo' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_unknown' },
    );
    expect(prsUnknown.isError).toBe(true);
    expect(prsUnknown.output).toContain('unknown or closed');

    const wiUnknown = await wiTool.execute(
      { organization: 'contoso', project: 'core' },
      { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess_unknown' },
    );
    expect(wiUnknown.isError).toBe(true);
    expect(wiUnknown.output).toContain('unknown or closed');
  });
});
