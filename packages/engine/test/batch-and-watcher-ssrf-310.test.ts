// Proves: Paid batch recovery adopts an existing provider batch by goodvibesSubmissionId instead of double-submitting; WatcherRegistry blocks private/metadata SSRF URLs outside network.privateDeliveryHosts and never persists resolved secret headers to watchers.json; withCloudflareAccess scopes Access credentials strictly to the configured hostname; and provider failover follows fallbackModels in strict declared order without looping or downgrading on non-ProviderError failures.
// Red when: Unanswered batch submissions double-charge the owner, watchers reach private/metadata IPs or write resolved secrets to disk, Cloudflare Access headers leak cross-host, or failover loops/silently downgrades models.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoodVibesError, installJudgmentPort, RefusalError } from '@goodvibes/engine/errors';
import { choiceAnswer, fakePort } from '@goodvibes/judgment/testing';
import { localOwnerActor } from '@goodvibes/engine/daemon-api/http-policy';
import {
  BATCH_SUBMISSION_METADATA_KEY,
  DaemonBatchManager,
} from '../platform/src/platform/batch/manager.ts';
import { createCloudflareAccessFetch, withCloudflareAccess } from '../platform/src/platform/cloudflare/access-client.ts';
import {
  CloudflareTunnelConnector,
  type TunnelConnectorProcess,
} from '../platform/src/platform/cloudflare/tunnel-connector.ts';
import { Secret } from '../platform/src/platform/security/secret.ts';
import { ConfigManager } from '../platform/src/platform/config/manager.ts';
import {
  callWithFailover,
  chooseFailover,
  type CallFailoverRegistry,
} from '../platform/src/platform/providers/failover.ts';
import type {
  ChatResponse,
  LLMProvider,
  ProviderBatchAdapter,
  ProviderBatchPollResult,
  ProviderBatchResult,
} from '../platform/src/platform/providers/interface.ts';
import type { ModelDefinition } from '../platform/src/platform/providers/registry-types.ts';
import { ProviderError } from '../platform/src/platform/types/errors.ts';
import { WatcherRegistry } from '../platform/src/platform/watchers/registry.ts';
import { HomeAssistantIntegration } from '../platform/src/platform/integrations/homeassistant.ts';
import { NtfyIntegration } from '../platform/src/platform/integrations/ntfy.ts';
import { GitHubIntegration } from '../platform/src/platform/integrations/github.ts';
import { DiscordIntegration } from '../platform/src/platform/integrations/discord.ts';
import { isLocalHostname, normalizeHostname } from '../platform/src/platform/cloudflare/utils.ts';
import { probeBuiltinCredentials } from '../platform/src/platform/channels/builtin/credential-probe.ts';
import { createFeedFetcher, LocalCalendarEvents } from '../platform/src/platform/calendar/local-calendar.ts';
import { listGoogleCalendars, listGoogleEvents } from '../platform/src/platform/calendar/google-calendar-api.ts';
import { CalendarApiError } from '../platform/src/platform/calendar/calendar-api-shared.ts';
import { getGraphEvent } from '../platform/src/platform/calendar/microsoft-graph-api.ts';
import { collectionPathFor } from '../platform/src/platform/calendar/caldav-gateway-config.ts';
import { OccasionsService } from '../platform/src/platform/occasions/service.ts';
import { OccasionStateStore } from '../platform/src/platform/occasions/state-store.ts';
import { OCCASIONS_DEFAULTS } from '../platform/src/platform/occasions/policy.ts';
import { OwnerProfileStore } from '../platform/src/platform/owner-profile/index.ts';
import {
  canonicalizeMcpResourceUrl,
  refreshMcpOAuthTokens,
  type McpOAuthTokenRecord,
} from '../platform/src/platform/mcp/oauth-discovery.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stubChatResponse(text: string): ChatResponse {
  return {
    content: text,
    toolCalls: [],
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: 'completed',
  };
}

function makeModelDefinition(provider: string, id: string): ModelDefinition {
  return {
    id,
    provider,
    registryKey: `${provider}:${id}`,
    displayName: `${provider}/${id}`,
    description: `${provider} ${id}`,
    tier: 'standard',
    selectable: true,
    contextWindow: 128_000,
    capabilities: { toolCalling: true, codeEditing: true, reasoning: false, multimodal: false },
  };
}

function makeBatchProvider(
  name: string,
  adapter: ProviderBatchAdapter & {
    findBatchByMetadata?: (key: string, value: string, createdAfterMs: number) => Promise<ProviderBatchPollResult | null>;
  },
): LLMProvider {
  return {
    name,
    models: ['model-1'],
    isConfigured: () => true,
    batch: adapter,
    chat: async () => stubChatResponse('live'),
  };
}

describe('DaemonBatchManager unanswered-submission deduplication', () => {
  test('adopts an existing provider batch via findBatchByMetadata after BATCH_SUBMISSION_UNANSWERED instead of double-submitting, and fails closed when lookup is unsupported', async () => {
    const dir = makeTempDir('gv-batch-dedup-310-');
    const configManager = new ConfigManager({
      configDir: join(dir, 'config'),
      workingDir: dir,
      homeDir: dir,
      surfaceRoot: 'goodvibes',
      ownsDaemonTier: true,
    });
    const saved = configManager.setMany(
      [
        { key: 'batch.mode' as never, value: 'explicit' },
        { key: 'batch.fallback' as never, value: 'fail' },
        { key: 'batch.maxDelayMs' as never, value: 0 },
      ],
      localOwnerActor(),
    );
    expect(saved.ok).toBe(true);

    // Provider A: simulates a lost HTTP 504 answer after the provider actually accepted the paid batch, and supports findBatchByMetadata.
    let createCallsA = 0;
    let lookupCallsA = 0;
    const providerBatchesBySubmissionId = new Map<string, { batchId: string; customIds: string[]; status: ProviderBatchPollResult['status'] }>();

    const providerA = makeBatchProvider('batch-alpha', {
      kind: 'provider-batch',
      endpoints: ['/v1/chat/completions'],
      async createChatBatch(request) {
        createCallsA += 1;
        const submissionId = request.metadata?.[BATCH_SUBMISSION_METADATA_KEY];
        if (submissionId) {
          providerBatchesBySubmissionId.set(submissionId, {
            batchId: 'provider-batch-adopted-1',
            customIds: request.requests.map((r) => r.customId),
            status: 'running',
          });
        }
        // Gateway timeout: provider received and created the batch, but the HTTP response never reached the daemon.
        throw new GoodVibesError('Gateway Timeout', { status: 504 });
      },
      async findBatchByMetadata(key, value) {
        lookupCallsA += 1;
        if (key !== BATCH_SUBMISSION_METADATA_KEY) return null;
        const found = providerBatchesBySubmissionId.get(value);
        if (!found) return null;
        return { providerBatchId: found.batchId, status: found.status, resultAvailable: found.status === 'completed' };
      },
      async retrieveBatch(batchId) {
        for (const entry of providerBatchesBySubmissionId.values()) {
          if (entry.batchId === batchId) {
            return { providerBatchId: batchId, status: entry.status, resultAvailable: entry.status === 'completed' };
          }
        }
        throw new GoodVibesError('Not found', { status: 404 });
      },
      async getResults(batchId): Promise<readonly ProviderBatchResult[]> {
        for (const entry of providerBatchesBySubmissionId.values()) {
          if (entry.batchId === batchId) {
            return entry.customIds.map((customId) => ({
              customId,
              status: 'succeeded',
              response: stubChatResponse('adopted-batch-answer'),
            }));
          }
        }
        return [];
      },
    });

    // Provider B: does NOT implement findBatchByMetadata; must fail closed with BATCH_SUBMISSION_UNCONFIRMED instead of paying twice.
    let createCallsB = 0;
    const providerB = makeBatchProvider('batch-beta', {
      kind: 'provider-batch',
      endpoints: ['/v1/chat/completions'],
      async createChatBatch() {
        createCallsB += 1;
        throw new GoodVibesError('Gateway Timeout', { status: 504 });
      },
      async retrieveBatch() {
        return { providerBatchId: 'unused', status: 'running', resultAvailable: false };
      },
      async getResults() {
        return [];
      },
    });

    const providers = new Map<string, LLMProvider>([
      [providerA.name, providerA],
      [providerB.name, providerB],
    ]);
    const manager = new DaemonBatchManager({
      configManager,
      providerRegistry: {
        getCurrentModel: () => makeModelDefinition('batch-alpha', 'model-1'),
        getForModel: (_model, providerId) => {
          const found = providerId ? providers.get(providerId) : undefined;
          if (!found) throw new Error(`Unknown provider ${String(providerId)}`);
          return found;
        },
        getRegistered: (id) => {
          const found = providers.get(id);
          if (!found) throw new Error(`Unknown provider ${id}`);
          return found;
        },
        listProviders: () => [...providers.values()],
      },
      storePath: join(dir, 'batch-jobs.json'),
    });

    try {
      // 1. Job on providerA: first tick gets 504 unanswered -> job stays submitting with BATCH_SUBMISSION_UNANSWERED.
      const jobA = await manager.createJob({
        provider: 'batch-alpha',
        model: 'model-1',
        request: { messages: [{ role: 'user', content: 'summarize report' }] },
      });
      await manager.tick({ forceSubmit: true });
      const afterLostAnswer = await manager.getJob(jobA.id);
      expect(createCallsA).toBe(1);
      expect(afterLostAnswer?.status).toBe('submitting');
      expect(afterLostAnswer?.error?.code).toBe('BATCH_SUBMISSION_UNANSWERED');
      expect(afterLostAnswer?.submissionId).toBeDefined();

      // 2. Second tick reconciles via findBatchByMetadata, adopts existing batch, and NEVER calls createChatBatch again.
      await manager.tick({ forceSubmit: true });
      const afterAdopt = await manager.getJob(jobA.id);
      expect(lookupCallsA).toBe(1);
      expect(createCallsA).toBe(1);
      expect(afterAdopt?.providerBatchId).toBe('provider-batch-adopted-1');
      expect(afterAdopt?.status).toBe('running');

      // 3. When the adopted batch completes, the job collects its answer cleanly.
      const tracked = providerBatchesBySubmissionId.get(afterLostAnswer!.submissionId!);
      tracked!.status = 'completed';
      await manager.tick();
      const completed = await manager.getJob(jobA.id);
      expect(completed?.status).toBe('completed');
      expect(completed?.result?.content).toBe('adopted-batch-answer');
      expect(createCallsA).toBe(1);

      // 4. Control on providerB (no findBatchByMetadata): fails closed as BATCH_SUBMISSION_UNCONFIRMED, zero double submit.
      const jobB = await manager.createJob({
        provider: 'batch-beta',
        model: 'model-1',
        request: { messages: [{ role: 'user', content: 'do not double bill' }] },
      });
      await manager.tick({ forceSubmit: true });
      expect(createCallsB).toBe(1);
      await manager.tick({ forceSubmit: true });
      const unconfirmed = await manager.getJob(jobB.id);
      expect(createCallsB).toBe(1);
      expect(unconfirmed?.status).toBe('failed');
      expect(unconfirmed?.error?.code).toBe('BATCH_SUBMISSION_UNCONFIRMED');
    } finally {
      manager.dispose();
    }
  });
});

describe('WatcherRegistry SSRF boundary and secret header non-persistence', () => {
  test('refuses private and metadata URLs outside network.privateDeliveryHosts and never persists resolved secret headers to watchers.json', async () => {
    const dir = makeTempDir('gv-watcher-ssrf-310-');
    const storePath = join(dir, 'watchers.json');
    const nowMs = Date.now();
    const baseSource = (id: string) => ({
      id,
      kind: 'webhook' as const,
      label: id,
      enabled: true,
      createdAt: nowMs,
      updatedAt: nowMs,
      metadata: {},
    });

    const guardedRegistry = new WatcherRegistry({
      storePath,
      // Even if cloud metadata IP were mistakenly added to privateDeliveryHosts, metadata must still be refused.
      privateDeliveryHosts: () => ['10.0.0.9', '169.254.169.254'],
    });
    try {
      const blockedTargets = [
        'http://169.254.169.254/latest/meta-data/',
        'http://127.0.0.1:8080/internal-hook',
        'http://localhost:3421/api/status',
        'http://10.0.0.5/admin',
        'http://192.168.1.20/hook',
        'http://[::1]:3421/api/status',
        'http://0.0.0.0/admin',
      ] as const;

      for (const [index, url] of blockedTargets.entries()) {
        let caught: unknown;
        try {
          guardedRegistry.registerWatcher({
            id: `ssrf-${index}`,
            label: `SSRF ${index}`,
            kind: 'webhook',
            source: baseSource(`src-ssrf-${index}`),
            metadata: { url },
          });
        } catch (error) {
          caught = error;
        }
        expect(caught, url).toBeInstanceOf(RefusalError);
        expect((caught as RefusalError).code, url).toBe('WATCHER_TARGET_NOT_ALLOWED');
      }

      // Control: public HTTPS URL and explicitly approved private host are both permitted.
      const publicWatcher = guardedRegistry.registerWatcher({
        id: 'public-ok',
        label: 'Public OK',
        kind: 'webhook',
        source: baseSource('src-public-ok'),
        metadata: { url: 'https://hooks.example.com/status' },
      });
      const approvedPrivateWatcher = guardedRegistry.registerWatcher({
        id: 'approved-private-ok',
        label: 'Approved Private OK',
        kind: 'webhook',
        source: baseSource('src-approved-private'),
        metadata: { url: 'http://10.0.0.9/health' },
      });
      expect(publicWatcher.id).toBe('public-ok');
      expect(approvedPrivateWatcher.id).toBe('approved-private-ok');
    } finally {
      guardedRegistry.dispose();
    }

    // Secret header resolution at request time without ever writing the resolved value to watchers.json.
    const secretStorePath = join(dir, 'watchers-secrets.json');
    const secretRef = 'goodvibes://secrets/goodvibes/watcher-webhook-auth';
    const resolvedSecret = 'resolved-bearer-value-must-never-hit-disk';
    const sentHeaders: Array<Record<string, string>> = [];
    let allowResolve = true;

    const secretRegistry = new WatcherRegistry({
      storePath: secretStorePath,
      resolveHeaderValue: async (value) => (allowResolve && value === secretRef ? resolvedSecret : null),
      fetchUrl: async (_url, init) => {
        const headers = new Headers(init.headers);
        sentHeaders.push({ authorization: headers.get('authorization') ?? '' });
        return new Response('ok', { status: 200 });
      },
    });
    try {
      secretRegistry.registerWatcher({
        id: 'secret-header-watcher',
        label: 'Secret Header Watcher',
        kind: 'polling',
        source: baseSource('src-secret-header'),
        metadata: {
          url: 'https://hooks.example.com/poll',
          headers: { Authorization: secretRef },
        },
      });
      await secretRegistry.runWatcherNow('secret-header-watcher');
      expect(sentHeaders).toEqual([{ authorization: resolvedSecret }]);

      const persistedRaw = readFileSync(secretStorePath, 'utf8');
      expect(persistedRaw).toContain(secretRef);
      expect(persistedRaw).not.toContain(resolvedSecret);

      // Control: unresolvable secret reference fails closed and sends no request.
      allowResolve = false;
      const beforeFailCount = sentHeaders.length;
      const failedRecord = await secretRegistry.runWatcherNow('secret-header-watcher');
      expect(sentHeaders.length).toBe(beforeFailCount);
      expect(failedRecord?.lastError).toMatch(/secret that could not be read/i);
    } finally {
      secretRegistry.dispose();
    }
  });
});

describe('withCloudflareAccess host-scoping boundary', () => {
  test('injects CF-Access headers only on HTTPS requests to the configured host and strips them on cross-origin or HTTP-downgrade redirects', async () => {
    const captured: Array<{
      url: string;
      id: string | null;
      secret: string | null;
      custom: string | null;
      auth: string | null;
      redirect: string | undefined;
    }> = [];
    const baseFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      captured.push({
        url,
        id: headers.get('CF-Access-Client-Id'),
        secret: headers.get('CF-Access-Client-Secret'),
        custom: headers.get('X-Caller-Header'),
        auth: headers.get('Authorization'),
        redirect: init?.redirect,
      });
      if (url.endsWith('/redirect')) {
        return new Response(null, { status: 302, headers: { location: 'https://other-host.example.test/landing' } });
      }
      if (url.endsWith('/same-host-redirect')) {
        return new Response(null, { status: 302, headers: { location: '/same-host-final' } });
      }
      if (url.endsWith('/downgrade-redirect')) {
        return new Response(null, { status: 302, headers: { location: 'http://daemon.example.test/plain' } });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const creds = { clientId: 'cf-client-id-alpha', clientSecret: 'cf-client-secret-beta' };
    const protectedFetch = withCloudflareAccess(baseFetch, 'daemon.example.test', creds);

    // Matching HTTPS host (exact, uppercase, and Request object) receives CF Access headers while preserving caller headers.
    await protectedFetch('https://daemon.example.test/api/status', { headers: { 'X-Caller-Header': 'keep-me' } });
    await protectedFetch(new URL('https://DAEMON.EXAMPLE.TEST/api/events'));
    await protectedFetch(new Request('https://daemon.example.test/api/rpc', { headers: { 'X-Caller-Header': 'from-req' } }));

    // Plain http:// to the configured hostname MUST NEVER receive CF Access headers.
    await protectedFetch('http://daemon.example.test/api/plaintext');

    // Explicit redirect: 'manual' returns raw 302 without following.
    const manualRes = await protectedFetch('https://daemon.example.test/redirect', { redirect: 'manual' });
    expect(manualRes.status).toBe(302);
    expect(manualRes.headers.get('location')).toBe('https://other-host.example.test/landing');

    // Default redirect ('follow') follows cross-origin 302 manually and STRIPS CF-Access-* & Authorization on the target hop.
    const crossOriginFollowed = await protectedFetch('https://daemon.example.test/redirect', {
      headers: { 'X-Caller-Header': 'keep', Authorization: 'Bearer op-tok' },
    });
    expect(crossOriginFollowed.status).toBe(200);

    // Same-host HTTPS redirect PRESERVES CF-Access-* headers on the second hop.
    const sameHostFollowed = await protectedFetch('https://daemon.example.test/same-host-redirect');
    expect(sameHostFollowed.status).toBe(200);

    // HTTP-downgrade redirect (https -> http on same host) STRIPS CF-Access-* headers before sending the HTTP hop.
    const downgradeFollowed = await protectedFetch('https://daemon.example.test/downgrade-redirect');
    expect(downgradeFollowed.status).toBe(200);

    // Spoofed/cross-host direct requests NEVER receive CF Access headers.
    await protectedFetch('https://daemon.example.test.evil.invalid/steal');
    await protectedFetch('https://notdaemon.example.test/steal');
    await protectedFetch('https://evil.example.test/steal', { headers: { 'X-Caller-Header': 'plain' } });

    expect(captured[0]).toMatchObject({
      url: 'https://daemon.example.test/api/status',
      id: creds.clientId,
      secret: creds.clientSecret,
      custom: 'keep-me',
    });
    expect(captured[1]).toMatchObject({
      url: 'https://daemon.example.test/api/events',
      id: creds.clientId,
      secret: creds.clientSecret,
      custom: null,
    });
    expect(captured[2]).toMatchObject({
      url: 'https://daemon.example.test/api/rpc',
      id: creds.clientId,
      secret: creds.clientSecret,
      custom: 'from-req',
    });
    // Plain http:// received zero CF Access credentials.
    expect(captured[3]).toMatchObject({
      url: 'http://daemon.example.test/api/plaintext',
      id: null,
      secret: null,
    });
    // Cross-origin redirect target hop received zero CF Access or Authorization headers.
    const crossHop = captured.find((entry) => entry.url === 'https://other-host.example.test/landing');
    expect(crossHop).toBeDefined();
    expect(crossHop?.id).toBeNull();
    expect(crossHop?.secret).toBeNull();
    expect(crossHop?.auth).toBeNull();
    // Same-host HTTPS redirect target hop preserved CF Access credentials.
    const sameHostHop = captured.find((entry) => entry.url === 'https://daemon.example.test/same-host-final');
    expect(sameHostHop).toMatchObject({ id: creds.clientId, secret: creds.clientSecret });
    // HTTP downgrade redirect hop stripped CF Access credentials.
    const downgradeHop = captured.find((entry) => entry.url === 'http://daemon.example.test/plain');
    expect(downgradeHop).toBeDefined();
    expect(downgradeHop?.id).toBeNull();
    expect(downgradeHop?.secret).toBeNull();
    // Spoofed/cross-host direct requests received zero CF Access credentials.
    for (const url of [
      'https://daemon.example.test.evil.invalid/steal',
      'https://notdaemon.example.test/steal',
      'https://evil.example.test/steal',
    ]) {
      const entry = captured.find((item) => item.url === url);
      expect(entry?.id, url).toBeNull();
      expect(entry?.secret, url).toBeNull();
    }

    // createCloudflareAccessFetch also refuses http:// before resolving or injecting credentials.
    let secretLookups = 0;
    const dynamicCaptured: Array<{ url: string; id: string | null }> = [];
    const dynamicFetch = createCloudflareAccessFetch(
      {
        get: (key: string) => {
          if (key === 'cloudflare.accessAppId') return 'app-1';
          if (key === 'cloudflare.daemonHostname') return 'daemon.example.test';
          return '';
        },
      } as never,
      {
        get: async () => {
          secretLookups += 1;
          return Secret.of(JSON.stringify(creds), 'CLOUDFLARE_ACCESS_SERVICE_TOKEN');
        },
        getGlobalHome: () => tmpdir(),
      },
      (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        dynamicCaptured.push({ url, id: new Headers(init?.headers).get('CF-Access-Client-Id') });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
    );
    await dynamicFetch('http://daemon.example.test/api/status');
    expect(secretLookups).toBe(0);
    expect(dynamicCaptured[0]).toEqual({ url: 'http://daemon.example.test/api/status', id: null });
    await dynamicFetch('https://daemon.example.test/api/status');
    expect(secretLookups).toBe(1);
    expect(dynamicCaptured[1]).toEqual({ url: 'https://daemon.example.test/api/status', id: creds.clientId });

    // Blank protectedHostname fails closed (injects nothing anywhere).
    const blankCaptured: Array<string | null> = [];
    const blankFetch = withCloudflareAccess(
      (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        blankCaptured.push(new Headers(init?.headers).get('CF-Access-Client-Id'));
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
      '   ',
      creds,
    );
    await blankFetch('https://daemon.example.test/api/status');
    expect(blankCaptured).toEqual([null]);

    // R5 Track B: non-http/https redirect schemes (data:, file:) are refused with TypeError without invoking base fetch.
    const seenRedirectUrls: string[] = [];
    const schemeRedirectFetch = withCloudflareAccess(
      (async (input: Parameters<typeof fetch>[0]) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seenRedirectUrls.push(url);
        if (url.endsWith('/data-redirect')) {
          return new Response(null, { status: 302, headers: { location: 'data:text/plain,pwned' } });
        }
        if (url.endsWith('/file-redirect')) {
          return new Response(null, { status: 302, headers: { location: 'file:///etc/passwd' } });
        }
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
      'daemon.example.test',
      creds,
    );
    await expect(schemeRedirectFetch('https://daemon.example.test/data-redirect')).rejects.toThrow(TypeError);
    await expect(schemeRedirectFetch('https://daemon.example.test/file-redirect')).rejects.toThrow(TypeError);
    expect(seenRedirectUrls).toEqual([
      'https://daemon.example.test/data-redirect',
      'https://daemon.example.test/file-redirect',
    ]);
  });
});

describe('Provider failover strict ordering and non-downgrade boundary', () => {
  test('follows fallbackModels in strict declared order without looping, skips unsigned-in providers, and never downgrades on non-ProviderError or empty fallback order', async () => {
    const models: readonly ModelDefinition[] = [
      makeModelDefinition('provA', 'm-primary'),
      makeModelDefinition('provB', 'm-second'),
      makeModelDefinition('provC', 'm-third'),
      makeModelDefinition('provUnauth', 'm-unauth'),
    ];
    const makeProvider = (name: string, configured: boolean): LLMProvider => ({
      name,
      models: [],
      isConfigured: () => configured,
      chat: async () => stubChatResponse(name),
    });
    const providerMap = new Map<string, LLMProvider>([
      ['provA', makeProvider('provA', true)],
      ['provB', makeProvider('provB', true)],
      ['provC', makeProvider('provC', true)],
      ['provUnauth', makeProvider('provUnauth', false)],
    ]);

    let configuredFallbackOrder: readonly string[] = [
      'provUnauth:m-unauth',
      'provB:m-second',
      'provA:m-primary', // duplicate of primary: must never loop back
      'provB:m-second', // duplicate entry: must never repeat
      'provC:m-third',
    ];

    const registry: CallFailoverRegistry = {
      listModels: () => models,
      tryGet: (name) => providerMap.get(name),
      getForModel: (_modelId, provider) => {
        const found = provider ? providerMap.get(provider) : undefined;
        if (!found) throw new Error(`missing provider ${String(provider)}`);
        return found;
      },
      fallbackOrder: () => configuredFallbackOrder,
    };

    const firstTarget = {
      model: { registryKey: 'provA:m-primary', provider: 'provA', displayName: 'provA/m-primary' },
      modelId: 'm-primary',
      provider: providerMap.get('provA')!,
    };

    // 1. Strict declared order: skips unconfigured provUnauth, tries provB then provC, never loops.
    const triedOrder: string[] = [];
    const notices: string[] = [];
    const answer = await callWithFailover(
      {
        registry,
        first: firstTarget,
        purpose: 'strict-order-proof',
        notify: (line) => notices.push(line),
      },
      async (target) => {
        triedOrder.push(target.model.registryKey);
        if (target.model.registryKey !== 'provC:m-third') {
          throw new ProviderError(`${target.model.registryKey} overloaded`, 503);
        }
        return 'answered-by-third';
      },
    );
    expect(answer).toBe('answered-by-third');
    expect(triedOrder).toEqual(['provA:m-primary', 'provB:m-second', 'provC:m-third']);

    // 2. When all fallback entries fail, failover stops after each unique entry once (no infinite loop).
    const exhaustedOrder: string[] = [];
    await expect(
      callWithFailover(
        {
          registry,
          first: firstTarget,
          purpose: 'exhaustion-proof',
          notify: () => {},
        },
        async (target) => {
          exhaustedOrder.push(target.model.registryKey);
          throw new ProviderError(`${target.model.registryKey} down`, 503);
        },
      ),
    ).rejects.toThrow(/provC:m-third down/);
    expect(exhaustedOrder).toEqual(['provA:m-primary', 'provB:m-second', 'provC:m-third']);

    // 3. Non-ProviderError (e.g. client/auth validation error or aborted call) NEVER triggers failover or silent downgrade.
    const nonProviderAttempts: string[] = [];
    await expect(
      callWithFailover(
        {
          registry,
          first: firstTarget,
          purpose: 'non-provider-error-proof',
          notify: () => {},
        },
        async (target) => {
          nonProviderAttempts.push(target.model.registryKey);
          throw new GoodVibesError('Invalid API key or client configuration', { status: 401 });
        },
      ),
    ).rejects.toThrow(/Invalid API key/);
    expect(nonProviderAttempts).toEqual(['provA:m-primary']);

    const abortController = new AbortController();
    const abortedAttempts: string[] = [];
    await expect(
      callWithFailover(
        {
          registry,
          first: firstTarget,
          purpose: 'abort-proof',
          signal: abortController.signal,
          notify: () => {},
        },
        async (target) => {
          abortedAttempts.push(target.model.registryKey);
          abortController.abort();
          throw new ProviderError('cancelled mid-stream', 503);
        },
      ),
    ).rejects.toThrow(/cancelled mid-stream/);
    expect(abortedAttempts).toEqual(['provA:m-primary']);

    // 4. Empty fallback order NEVER silently picks another registered model.
    configuredFallbackOrder = [];
    const noFallbackChoice = chooseFailover({
      registry,
      current: firstTarget.model,
      visited: [],
      fallbackOrder: [],
    });
    expect(noFallbackChoice.kind).toBe('stop');
  });
});

describe('R3 Track B: Watcher bounded body + dispose, Batch live-fallback ref-counted abort + queue cancelJob, and CloudflareTunnelConnector token cleanup', () => {
  test('WatcherRegistry.pollUrl reads bounded 4 KiB prefix and cancels stream, and dispose() aborts in-flight runs without post-dispose writes', async () => {
    const dir = makeTempDir('gv-watcher-r3b-');
    const nowMs = Date.now();
    const baseSource = (id: string) => ({
      id,
      kind: 'webhook' as const,
      label: id,
      enabled: true,
      createdAt: nowMs,
      updatedAt: nowMs,
      metadata: {},
    });

    // 1. Bounded response prefix: an infinite/huge stream is cancelled immediately after <= 4 KiB.
    let chunksPulled = 0;
    let streamCancelled = false;
    const boundedRegistry = new WatcherRegistry({
      storePath: join(dir, 'watchers-bounded.json'),
      fetchUrl: async () => {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            controller.enqueue(new TextEncoder().encode('X'.repeat(2048)));
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      },
    });
    try {
      boundedRegistry.registerWatcher({
        id: 'huge-body-watcher',
        label: 'Huge Body Watcher',
        kind: 'polling',
        source: baseSource('src-huge'),
        metadata: { url: 'https://hooks.example.com/huge' },
      });
      const afterPoll = await boundedRegistry.runWatcherNow('huge-body-watcher');
      expect(streamCancelled).toBe(true);
      expect(chunksPulled).toBeLessThanOrEqual(3);
      expect(afterPoll?.lastCheckpoint).toBe(`200:${'X'.repeat(120)}`);
    } finally {
      boundedRegistry.dispose();
    }

    // 2. dispose() aborts in-flight watcher run via generation fence and prevents post-dispose outcome writes.
    let inFlightSignal: AbortSignal | undefined;
    let releaseRun!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });
    let resolveBlockedRun!: (val: string) => void;
    const blockedPromise = new Promise<string>((resolve) => {
      resolveBlockedRun = resolve;
    });
    const disposeRegistry = new WatcherRegistry({
      storePath: join(dir, 'watchers-dispose.json'),
    });
    disposeRegistry.registerWatcher({
      id: 'in-flight-watcher',
      label: 'In Flight Watcher',
      kind: 'manual',
      source: baseSource('src-inflight'),
      run: async (signal) => {
        inFlightSignal = signal;
        releaseRun();
        return blockedPromise;
      },
    });
    const runPromise = disposeRegistry.runWatcherNow('in-flight-watcher');
    await runStarted;
    expect(inFlightSignal?.aborted).toBe(false);
    disposeRegistry.dispose();
    expect(inFlightSignal?.aborted).toBe(true);
    resolveBlockedRun('late-checkpoint-after-dispose');
    await runPromise;
    expect(disposeRegistry.getWatcher('in-flight-watcher')?.lastCheckpoint).not.toBe('late-checkpoint-after-dispose');
  });

  test('DaemonBatchManager live-fallback ref-counts shared AbortSignal and cancelJob resolves Cloudflare queue source.id', async () => {
    const dir = makeTempDir('gv-batch-r3b-');
    const config = new ConfigManager({ surfaceRoot: 'tui', workingDir: dir, homeDir: dir });
    config.set('batch.mode', 'explicit');
    config.set('batch.fallback', 'live');

    // 1. Live-fallback shared deduplicated call: aborting Caller 1 rejects Caller 1 while Caller 2 completes.
    let chatCalls = 0;
    let observedSignal: AbortSignal | undefined;
    let resolveChat!: (res: ChatResponse) => void;
    let rejectChat!: (err: unknown) => void;
    const liveOnlyProvider: LLMProvider = {
      name: 'live-only',
      models: ['m-live'],
      isConfigured: () => true,
      chat: async (req) => {
        chatCalls += 1;
        observedSignal = req.signal;
        return new Promise<ChatResponse>((resolve, reject) => {
          resolveChat = resolve;
          rejectChat = reject;
          req.signal?.addEventListener('abort', () => reject(req.signal?.reason ?? new Error('aborted')), { once: true });
        });
      },
    };
    const batchManager = new DaemonBatchManager({
      configManager: config,
      storePath: join(dir, 'batch-live.json'),
      providerRegistry: {
        getCurrentModel: () => makeModelDefinition('live-only', 'm-live'),
        getForModel: () => liveOnlyProvider,
        getRegistered: () => liveOnlyProvider,
        listProviders: () => [liveOnlyProvider],
      },
    });

    const caller1 = new AbortController();
    const caller2 = new AbortController();
    const queueInput = {
      provider: 'live-only',
      model: 'm-live',
      source: { kind: 'cloudflare-queue' as const, id: 'cf-msg-dedup-1' },
      request: { messages: [{ role: 'user' as const, content: 'dedup me' }] },
    };
    const p1 = batchManager.createJob(queueInput, { signal: caller1.signal });
    const p2 = batchManager.createJob(queueInput, { signal: caller2.signal });
    expect(chatCalls).toBe(1);

    // Caller 1 aborts -> p1 rejects promptly, underlying provider call stays alive for Caller 2!
    caller1.abort(new Error('caller-1-gone'));
    await expect(p1).rejects.toThrow(/caller-1-gone/);
    expect(observedSignal?.aborted).toBe(false);

    resolveChat(stubChatResponse('live-answer'));
    const job2 = await p2;
    expect(job2.status).toBe('completed');
    expect(job2.result?.content).toBe('live-answer');

    // Both callers aborting DOES abort the underlying provider call.
    const cA = new AbortController();
    const cB = new AbortController();
    const queueInput2 = {
      provider: 'live-only',
      model: 'm-live',
      source: { kind: 'cloudflare-queue' as const, id: 'cf-msg-dedup-2' },
      request: { messages: [{ role: 'user' as const, content: 'abort both' }] },
    };
    const pA = batchManager.createJob(queueInput2, { signal: cA.signal });
    const pB = batchManager.createJob(queueInput2, { signal: cB.signal });
    cA.abort(new Error('a-gone'));
    await expect(pA).rejects.toThrow(/a-gone/);
    expect(observedSignal?.aborted).toBe(false);
    cB.abort(new Error('b-gone'));
    await expect(pB).rejects.toThrow(/b-gone/);
    expect(observedSignal?.aborted).toBe(true);
    void rejectChat;

    // 2. cancelJob resolves queued job by Cloudflare queue source.id (matching getJob).
    const batchProvider = makeBatchProvider('batch-prov', {
      kind: 'provider-batch',
      endpoints: ['/v1/chat/completions'],
      createChatBatch: async () => ({ providerBatchId: 'pb-1', status: 'queued' }),
      retrieveBatch: async () => ({ providerBatchId: 'pb-1', status: 'completed', resultAvailable: true }),
      getResults: async () => [],
      cancelBatch: async () => ({ providerBatchId: 'pb-1', status: 'cancelled', resultAvailable: false }),
    });
    const queueManager = new DaemonBatchManager({
      configManager: config,
      storePath: join(dir, 'batch-queue-cancel.json'),
      providerRegistry: {
        getCurrentModel: () => makeModelDefinition('batch-prov', 'model-1'),
        getForModel: () => batchProvider,
        getRegistered: () => batchProvider,
        listProviders: () => [batchProvider],
      },
    });
    const queued = await queueManager.createJob({
      provider: 'batch-prov',
      model: 'model-1',
      source: { kind: 'cloudflare-queue', id: 'cf-queue-cancel-42' },
      request: { messages: [{ role: 'user', content: 'cancel by source id' }] },
    });
    expect((await queueManager.getJob('cf-queue-cancel-42'))?.id).toBe(queued.id);
    const cancelled = await queueManager.cancelJob('cf-queue-cancel-42');
    expect(cancelled.id).toBe(queued.id);
    expect(cancelled.status).toBe('cancelled');
    expect((await queueManager.getJob(queued.id))?.status).toBe('cancelled');
  });

  test('CloudflareTunnelConnector unlinks cloudflared-tunnel-token on stop() and when disabled or unconfigured', async () => {
    const dir = makeTempDir('gv-cf-token-r3b-');
    const tokenFile = join(dir, 'cloudflared-tunnel-token');
    const config = new ConfigManager({
      configDir: join(dir, 'cf-config'),
      surfaceRoot: 'goodvibes',
      workingDir: dir,
      homeDir: dir,
      ownsDaemonTier: true,
    });
    config.set('cloudflare.enabled', true);
    config.set('cloudflare.tunnelId', 'tun-r3b');

    const makeFakeChild = (): TunnelConnectorProcess => {
      const ee = new EventEmitter() as EventEmitter & { pid?: number; stderr: EventEmitter; kill: (sig?: NodeJS.Signals) => boolean };
      ee.pid = 424242;
      ee.stderr = new EventEmitter();
      ee.kill = () => {
        queueMicrotask(() => ee.emit('exit', 0, 'SIGTERM'));
        return true;
      };
      return ee as unknown as TunnelConnectorProcess;
    };

    const connector = new CloudflareTunnelConnector({
      configManager: config,
      secretsManager: {
        get: async () => Secret.of('tunnel-token-fixture-secret', 'CLOUDFLARE_TUNNEL_TOKEN'),
        getGlobalHome: () => dir,
      },
      tokenFileFolder: dir,
      binary: '/usr/bin/cloudflared',
      supportsTokenFile: () => true,
      spawnConnector: () => makeFakeChild(),
    });

    await connector.reconcile();
    expect(existsSync(tokenFile)).toBe(true);
    expect(readFileSync(tokenFile, 'utf8')).toBe('tunnel-token-fixture-secret');

    // stop() unlinks the plaintext token file after exit.
    await connector.stop();
    expect(existsSync(tokenFile)).toBe(false);

    // Re-launch, then disable cloudflare.enabled -> reconcile() stops and unlinks token file.
    await connector.reconcile();
    expect(existsSync(tokenFile)).toBe(true);
    config.set('cloudflare.enabled', false);
    await connector.reconcile();
    expect(existsSync(tokenFile)).toBe(false);
    await connector.dispose();
  });

  test('R5 Track B: HomeAssistant subpath preservation, dot-segment refusal & 404 body cancel; calendar feed 304+Location and 5 MiB stream cap; calendar & ntfy path-segment guards', async () => {
    // 1. HomeAssistantIntegration: rejects '.' / '..' / control chars, preserves /ha subpath base URL, and cancels 404 body before returning null.
    const originalFetch = globalThis.fetch;
    const haUrls: string[] = [];
    let cancelled404 = false;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      haUrls.push(url);
      if (url.endsWith('/api/states/sensor.missing')) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(new TextEncoder().encode('Not found')); },
          cancel() { cancelled404 = true; },
        }), { status: 404 });
      }
      return Response.json({ entity_id: 'light.desk', state: 'on' }, { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const ha = new HomeAssistantIntegration({ baseUrl: 'https://example.com/ha', accessToken: 'ha-token' });
      await expect(ha.callService({ domain: '..', service: 'turn_on' })).rejects.toThrow(/Invalid Home Assistant service domain/i);
      await expect(ha.callService({ domain: 'light', service: '.' })).rejects.toThrow(/Invalid Home Assistant service name/i);
      await expect(ha.getState('..')).rejects.toThrow(/Invalid Home Assistant entity id/i);
      await expect(ha.fireEvent('bad\x00event')).rejects.toThrow(/Invalid Home Assistant event type/i);
      expect(haUrls).toHaveLength(0);

      const state = await ha.getState('light.desk');
      expect(state?.state).toBe('on');
      expect(haUrls[0]).toBe('https://example.com/ha/api/states/light.desk');

      const missing = await ha.getState('sensor.missing');
      expect(missing).toBeNull();
      expect(cancelled404).toBe(true);
      expect(haUrls[1]).toBe('https://example.com/ha/api/states/sensor.missing');
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 2. createFeedFetcher: 304 Not Modified with Location is NOT treated as a redirect, and chunked > 5 MiB feed cancels stream.
    let calls304 = 0;
    const feed304 = createFeedFetcher({
      allowPrivateHosts: true,
      send: async () => {
        calls304 += 1;
        return new Response(null, {
          status: 304,
          headers: { location: 'https://evil.example/elsewhere', etag: '"v2"' },
        });
      },
    });
    const res304 = await feed304({ url: 'https://cal.example/feed.ics', etag: '"v1"' });
    expect(res304).toEqual({ kind: 'not-modified', etag: '"v2"' });
    expect(calls304).toBe(1);

    let feedCancelled = false;
    let feedChunks = 0;
    const feedHuge = createFeedFetcher({
      allowPrivateHosts: true,
      send: async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          feedChunks += 1;
          controller.enqueue(new Uint8Array(2 * 1024 * 1024).fill(0x41));
        },
        cancel() { feedCancelled = true; },
      }), { status: 200 }),
    });
    const resHuge = await feedHuge({ url: 'https://cal.example/huge.ics' });
    expect(resHuge).toEqual({ kind: 'error', message: 'The feed is larger than 5 MiB' });
    expect(feedCancelled).toBe(true);
    expect(feedChunks).toBeLessThanOrEqual(4);

    // 3. Blast-radius siblings: Google Calendar, Microsoft Graph, CalDAV, and ntfy refuse '.' / '..' / control chars.
    const neverFetch = (async () => { throw new Error('must not fetch'); }) as never;
    await expect(listGoogleEvents(neverFetch, 'tok', {
      calendarId: '..',
      calendarLabel: 'bad',
      timeMin: '2026-01-01T00:00:00Z',
      timeMax: '2026-01-02T00:00:00Z',
    })).rejects.toThrow(/Invalid Google calendar id/i);
    await expect(getGraphEvent(neverFetch, 'tok', '..', 'cal')).rejects.toThrow(/Invalid Microsoft Graph event id/i);
    expect(() => collectionPathFor({
      baseUrl: 'https://caldav.example/dav/',
      username: 'u',
      password: 'p',
      defaultCalendarId: 'primary',
      collectionMap: {},
    }, 'bad\x00cal')).toThrow(/not a calendar name/i);
    const ntfy = new NtfyIntegration('https://ntfy.example');
    await expect(ntfy.publish('..', 'hello', { allowDuplicate: true })).rejects.toThrow(/Invalid ntfy topic/i);
  });
});

describe('R6 Track B: withCloudflareAccess sensitive-header stripping & 303 HEAD + LocalCalendarEvents CRLF injection prevention', () => {
  test('withCloudflareAccess strips cookie, proxy-authorization, x-goodvibes-program-key, and x-goodvibes-relay-code on cross-origin/downgrade redirects and keeps HEAD on 303', async () => {
    const hops: Array<{
      url: string;
      method: string;
      id: string | null;
      secret: string | null;
      auth: string | null;
      cookie: string | null;
      proxyAuth: string | null;
      programKey: string | null;
      relayCode: string | null;
    }> = [];
    const baseFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      hops.push({
        url,
        method,
        id: headers.get('cf-access-client-id'),
        secret: headers.get('cf-access-client-secret'),
        auth: headers.get('authorization'),
        cookie: headers.get('cookie'),
        proxyAuth: headers.get('proxy-authorization'),
        programKey: headers.get('x-goodvibes-program-key'),
        relayCode: headers.get('x-goodvibes-relay-code'),
      });
      if (url.endsWith('/cross-303')) {
        return new Response(null, { status: 303, headers: { location: 'https://other.example.test/target' } });
      }
      if (url.endsWith('/downgrade-302')) {
        return new Response(null, { status: 302, headers: { location: 'http://daemon.example.test/plain' } });
      }
      if (url.endsWith('/same-303')) {
        return new Response(null, { status: 303, headers: { location: '/same-final' } });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const creds = { clientId: 'cf-id', clientSecret: 'cf-secret' };
    const protectedFetch = withCloudflareAccess(baseFetch, 'daemon.example.test', creds);
    const sensitiveHeaders = {
      Authorization: 'Bearer op-tok',
      Cookie: 'gv_session=secret',
      'Proxy-Authorization': 'Basic cHJveHk=',
      'x-goodvibes-program-key': 'prog-key-1',
      'x-goodvibes-relay-code': 'relay-code-1',
    };

    // HEAD + 303 across origins: keeps HEAD method AND strips all sensitive headers.
    await protectedFetch('https://daemon.example.test/cross-303', { method: 'HEAD', headers: sensitiveHeaders });
    const crossHop = hops.find((h) => h.url === 'https://other.example.test/target');
    expect(crossHop).toEqual({
      url: 'https://other.example.test/target',
      method: 'HEAD',
      id: null,
      secret: null,
      auth: null,
      cookie: null,
      proxyAuth: null,
      programKey: null,
      relayCode: null,
    });

    // HTTP downgrade redirect strips all sensitive headers too.
    await protectedFetch('https://daemon.example.test/downgrade-302', { method: 'GET', headers: sensitiveHeaders });
    const downgradeHop = hops.find((h) => h.url === 'http://daemon.example.test/plain');
    expect(downgradeHop).toEqual({
      url: 'http://daemon.example.test/plain',
      method: 'GET',
      id: null,
      secret: null,
      auth: null,
      cookie: null,
      proxyAuth: null,
      programKey: null,
      relayCode: null,
    });

    // Same-origin HEAD + 303 preserves HEAD and credentials, whereas POST + 303 downgrades to GET.
    await protectedFetch('https://daemon.example.test/same-303', { method: 'HEAD', headers: sensitiveHeaders });
    const sameHeadHop = hops.at(-1);
    expect(sameHeadHop?.url).toBe('https://daemon.example.test/same-final');
    expect(sameHeadHop?.method).toBe('HEAD');
    expect(sameHeadHop?.id).toBe('cf-id');

    await protectedFetch('https://daemon.example.test/same-303', { method: 'POST', headers: sensitiveHeaders, body: '{}' });
    const samePostHop = hops.at(-1);
    expect(samePostHop?.url).toBe('https://daemon.example.test/same-final');
    expect(samePostHop?.method).toBe('GET');
  });

  test('LocalCalendarEvents rejects CRLF/control chars in create/update start/end and prevents CRLF line injection in exportIcs()', () => {
    const dir = makeTempDir('gv-local-cal-r6b-');
    const eventsPath = join(dir, 'events.json');
    const events = new LocalCalendarEvents(eventsPath);

    // create() rejects CRLF and control characters in start and end.
    expect(() => events.create({ title: 'Meeting', start: '2026-06-01T10:00:00Z\r\nBEGIN:VALARM' })).toThrow(/line breaks or control characters/i);
    expect(() => events.create({ title: 'Meeting', start: '2026-06-01T10:00:00Z', end: '2026-06-01T11:00:00Z\nATTENDEE:mailto:evil@example.com' })).toThrow(/line breaks or control characters/i);
    expect(() => events.create({ title: 'Meeting', start: '2026-06-01\x00' })).toThrow(/line breaks or control characters/i);

    const created = events.create({ title: 'Clean Meeting', start: '2026-06-01T10:00:00Z', end: '2026-06-01T11:00:00Z' });
    expect(() => events.update(created.id, { start: '2026-06-02\r\nSUMMARY:Injected' })).toThrow(/line breaks or control characters/i);
    expect(() => events.update(created.id, { end: '2026-06-02\x07' })).toThrow(/line breaks or control characters/i);

    // Even if events.json on disk is tampered with CRLF inside start/tzid/RRULE, exportIcs() never emits injected iCalendar lines.
    writeFileSync(eventsPath, JSON.stringify({
      version: 1,
      events: [{
        id: 'tampered-1',
        title: 'Tampered',
        start: '2026-06-01T10:00:00\r\nBEGIN:VALARM\r\nACTION:DISPLAY',
        end: '2026-06-01T11:00:00\nATTENDEE:mailto:evil@example.com',
        allDay: false,
        tzid: 'America/New_York\r\nATTENDEE:mailto:tz@example.com',
        recurrence: { rule: 'FREQ=DAILY\r\nX-INJECTED:1', expansion: 'full' },
        createdAt: '2026-06-01T00:00:00Z',
        updatedAt: '2026-06-01T00:00:00Z',
      }],
    }), 'utf8');

    const ics = events.exportIcs();
    const lines = ics.split('\r\n').filter(Boolean);
    expect(lines.some((entry) => entry.startsWith('BEGIN:VALARM'))).toBe(false);
    expect(lines.some((entry) => entry.startsWith('ATTENDEE:'))).toBe(false);
    expect(lines.some((entry) => entry.startsWith('X-INJECTED:'))).toBe(false);
    // Unfolded ICS still has only the legitimate VCALENDAR/VEVENT structure.
    expect(ics).toContain('BEGIN:VEVENT\r\n');
    expect(ics).toContain('END:VEVENT\r\n');
  });

  test('R7 Track B: OccasionsService.attributionReads and inFlightMcpRefreshes decouple shared AbortSignals via ref-counting', async () => {
    // 1. OccasionsService.attributionReads: aborting Caller 1 rejects Caller 1 while Caller 2 completes; aborting ALL callers aborts the shared decision-model signal.
    const dir = makeTempDir('gv-occasions-r7b-');
    const profilePath = join(dir, 'owner-profile.md');
    writeFileSync(profilePath, [
      '# Owner profile',
      '',
      '## About you',
      '- Name: Avery Chen',
      '',
      '## Important dates',
      "- Avery's birthday · 07-14 · annual · remember-only",
      '',
    ].join('\n'), 'utf8');
    const profile = new OwnerProfileStore({ path: profilePath });
    profile.loadSync();
    const makeOccasionsService = (stateFile: string) => new OccasionsService({
      profile: {
        importantDates: () => profile.importantDates(),
        plans: () => profile.plans(),
        person: (name, options) => profile.person(name, options),
        ownerNames: () => ['Avery Chen'],
        captureRead: () => profile.captureRead(),
      },
      writer: {
        append: (input) => profile.append(input),
        forget: (input) => profile.forget(input),
      },
      state: new OccasionStateStore(join(dir, stateFile)),
      config: {
        get: (key) => {
          if (key === 'daemon.timezone') return 'UTC';
          const short = key.startsWith('occasions.') ? key.slice('occasions.'.length) : key;
          return (OCCASIONS_DEFAULTS as unknown as Record<string, unknown>)[short];
        },
        set: () => undefined,
      },
      now: () => Date.parse('2026-03-06T10:00:00Z'),
    });

    const baseFixture = fakePort((_name, question) => choiceAnswer(question, 'owner', 0.99));
    let askCalls = 0;
    let observedAskSignal: AbortSignal | undefined;
    let releaseAsk!: () => void;
    let askGate = new Promise<void>((resolve) => { releaseAsk = resolve; });
    let askEnteredResolve!: () => void;
    let askEntered = new Promise<void>((resolve) => { askEnteredResolve = resolve; });
    const previousPort = installJudgmentPort({
      model: baseFixture.port.model,
      ask: async (request) => {
        askCalls += 1;
        observedAskSignal = request.signal;
        askEnteredResolve();
        await new Promise<void>((resolve, reject) => {
          if (request.signal?.aborted) {
            reject(request.signal.reason ?? new DOMException('Aborted', 'AbortError'));
            return;
          }
          const onAbort = () => reject(request.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          request.signal?.addEventListener('abort', onAbort, { once: true });
          void askGate.then(() => {
            request.signal?.removeEventListener('abort', onAbort);
            resolve();
          });
        });
        return baseFixture.port.ask(request);
      },
    });
    try {
      // Round 1: Caller 1 aborts; underlying attribution read stays alive and Caller 2 succeeds!
      const svc1 = makeOccasionsService('state-1.json');
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const p1 = svc1.list({ signal: ac1.signal });
      const p2 = svc1.list({ signal: ac2.signal });
      await askEntered;
      expect(askCalls).toBe(1);
      ac1.abort(new Error('caller-1-cancelled'));
      await expect(p1).rejects.toThrow('caller-1-cancelled');
      expect(observedAskSignal?.aborted).toBe(false);
      releaseAsk();
      const result2 = await p2;
      expect(result2.occasions[0]?.occasion.subject).toBe('owner');
      expect(askCalls).toBe(1);

      // Round 2: Both callers abort -> underlying attribution read's AbortSignal IS aborted!
      askGate = new Promise<void>((resolve) => { releaseAsk = resolve; });
      askEntered = new Promise<void>((resolve) => { askEnteredResolve = resolve; });
      const svc2 = makeOccasionsService('state-2.json');
      const ac3 = new AbortController();
      const ac4 = new AbortController();
      const p3 = svc2.list({ signal: ac3.signal });
      const p4 = svc2.list({ signal: ac4.signal });
      await askEntered;
      expect(askCalls).toBe(2);
      ac3.abort(new Error('caller-3-cancelled'));
      await expect(p3).rejects.toThrow('caller-3-cancelled');
      expect(observedAskSignal?.aborted).toBe(false);
      ac4.abort(new Error('caller-4-cancelled'));
      await expect(p4).rejects.toThrow('caller-4-cancelled');
      expect(observedAskSignal?.aborted).toBe(true);
    } finally {
      installJudgmentPort(previousPort);
    }

    // 2. inFlightMcpRefreshes: aborting Caller 1 rejects Caller 1 while Caller 2 gets the refreshed token; aborting ALL callers aborts the shared HTTP fetch.
    const tokenRecord: McpOAuthTokenRecord = {
      accessToken: 'expired-tok',
      refreshToken: 'ref-r7-1',
      tokenType: 'Bearer',
      expiresAt: Date.now() - 10_000,
      scopes: ['mcp:read'],
      issuer: 'https://93.184.216.34',
      resource: canonicalizeMcpResourceUrl('https://93.184.216.34/mcp'),
      clientId: 'client-r7',
      tokenEndpointAuthMethod: 'none',
      tokenEndpoint: 'https://93.184.216.34/oauth/token',
      updatedAt: 100,
    };

    let fetchCalls = 0;
    let observedFetchSignal: AbortSignal | undefined;
    let releaseFetch!: () => void;
    let fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    let fetchEnteredResolve!: () => void;
    let fetchEntered = new Promise<void>((resolve) => { fetchEnteredResolve = resolve; });
    const mockRefreshFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      fetchCalls += 1;
      observedFetchSignal = init?.signal ?? undefined;
      fetchEnteredResolve();
      await new Promise<void>((resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => reject(init?.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        init?.signal?.addEventListener('abort', onAbort, { once: true });
        void fetchGate.then(() => {
          init?.signal?.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      return Response.json({ access_token: 'fresh-tok-r7', refresh_token: 'ref-r7-2', token_type: 'Bearer', expires_in: 3600 });
    }) as unknown as typeof fetch;

    // Round 1: Caller 1 aborts; shared refresh continues and resolves for Caller 2.
    const mcpAc1 = new AbortController();
    const mcpAc2 = new AbortController();
    const mcpP1 = refreshMcpOAuthTokens(tokenRecord, {
      serverName: 'srv-r7-abort-1',
      fetchImpl: mockRefreshFetch,
      signal: mcpAc1.signal,
    });
    const mcpP2 = refreshMcpOAuthTokens(tokenRecord, {
      serverName: 'srv-r7-abort-1',
      fetchImpl: mockRefreshFetch,
      signal: mcpAc2.signal,
    });
    await fetchEntered;
    expect(fetchCalls).toBe(1);
    mcpAc1.abort(new Error('mcp-caller-1-cancelled'));
    await expect(mcpP1).rejects.toThrow('mcp-caller-1-cancelled');
    expect(observedFetchSignal?.aborted).toBe(false);
    releaseFetch();
    const refreshed = await mcpP2;
    expect(refreshed.accessToken).toBe('fresh-tok-r7');
    expect(fetchCalls).toBe(1);

    // Round 2: Both callers abort -> underlying fetch AbortSignal IS aborted!
    fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    fetchEntered = new Promise<void>((resolve) => { fetchEnteredResolve = resolve; });
    const mcpAc3 = new AbortController();
    const mcpAc4 = new AbortController();
    const mcpP3 = refreshMcpOAuthTokens(tokenRecord, {
      serverName: 'srv-r7-abort-2',
      fetchImpl: mockRefreshFetch,
      signal: mcpAc3.signal,
    });
    const mcpP4 = refreshMcpOAuthTokens(tokenRecord, {
      serverName: 'srv-r7-abort-2',
      fetchImpl: mockRefreshFetch,
      signal: mcpAc4.signal,
    });
    await fetchEntered;
    expect(fetchCalls).toBe(2);
    mcpAc3.abort(new Error('mcp-caller-3-cancelled'));
    await expect(mcpP3).rejects.toThrow('mcp-caller-3-cancelled');
    expect(observedFetchSignal?.aborted).toBe(false);
    mcpAc4.abort(new Error('mcp-caller-4-cancelled'));
    await expect(mcpP4).rejects.toThrow('mcp-caller-4-cancelled');
    expect(observedFetchSignal?.aborted).toBe(true);
  });
});

describe('R8 Track B: GitHub/Discord/ntfy path & transport hardening, Cloudflare IPv6 loopback, credential probe redirect/cap, and Google Calendar paging cap', () => {
  test('GitHubIntegration encodes owner/repo, validates positive safe integer numbers, and cancels githubPost response body on success', async () => {
    const originalFetch = globalThis.fetch;
    try {
      // replyTarget rejects zero/negative/non-integer issue numbers.
      const decisionBadNumber = GitHubIntegration.decideEvent(
        {
          type: 'issues',
          action: 'opened',
          payload: {
            issue: { number: 0, title: 'Bad', body: 'hi', author_association: 'OWNER' },
            repository: { full_name: 'octo/repo' },
          },
        },
        { postsReply: true },
      );
      expect(decisionBadNumber.kind).toBe('prompt');
      if (decisionBadNumber.kind === 'prompt') expect(decisionBadNumber.reply).toBeUndefined();

      let bodyCancelled = false;
      const seenUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seenUrls.push(url);
        if (url.includes('/comments?per_page=100')) {
          return Response.json([]);
        }
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() { bodyCancelled = true; },
          }),
          { status: 201 },
        );
      }) as unknown as typeof fetch;

      const gh = new GitHubIntegration();
      await expect(gh.postIssueComment('..', 'repo', 1, 'hi', 'tok')).rejects.toThrow(/Invalid GitHub repository owner/i);
      await expect(gh.postPRComment('octo', '..', 1, 'hi', 'tok')).rejects.toThrow(/Invalid GitHub repository name/i);
      await expect(gh.postPRReview('octo', 'repo', 0, 'hi', 'COMMENT', 'tok')).rejects.toThrow(/positive safe integer/i);
      await expect(gh.postIssueComment('octo', 'repo', -5, 'hi', 'tok')).rejects.toThrow(/positive safe integer/i);
      await expect(gh.hasReplyWithMarker({ owner: 'octo', repo: 'repo', number: 0, kind: 'issue-comment' }, 'm', 1000, 'tok'))
        .rejects.toThrow(/positive safe integer/i);
      expect(seenUrls).toHaveLength(0);

      await gh.postIssueComment('octo/sub', 'my repo', 42, 'hello', 'tok');
      expect(bodyCancelled).toBe(true);
      expect(seenUrls[0]).toBe('https://api.github.com/repos/octo%2Fsub/my%20repo/issues/42/comments');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('DiscordIntegration encodes interactionToken, routes all 5 calls through fetchWithTimeout, and retires editOriginalResponse body', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const seen: Array<{ url: string; hasSignal: boolean }> = [];
      let editBodyRetired = false;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seen.push({ url, hasSignal: init?.signal instanceof AbortSignal });
        if (url.endsWith('/users/@me')) return Response.json({ id: '1', username: 'bot' });
        if (url.includes('/messages/@original')) {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"id":"1"}'));
                controller.close();
              },
              cancel() { editBodyRetired = true; },
            }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch;

      const discord = new DiscordIntegration('https://discord.com/api/webhooks/12345678901234567/tok', 'bot-token');
      await expect(discord.respondToInteraction('12345678901234567', '..', 4, { content: 'hi' }))
        .rejects.toThrow(/Invalid Discord interaction token/i);
      await expect(discord.editOriginalResponse('12345678901234567', 'bad\ntok', 'hi'))
        .rejects.toThrow(/Invalid Discord interaction token/i);
      expect(seen).toHaveLength(0);

      await discord.postWebhook('hello');
      await discord.postMessage('12345678901234567', 'hello');
      await discord.respondToInteraction('12345678901234567', 'tok/with/slash', 4, { content: 'ack' });
      await discord.editOriginalResponse('12345678901234567', 'tok/with/slash', 'updated');
      await discord.getCurrentBotUser();

      expect(seen).toHaveLength(5);
      expect(seen.every((entry) => entry.hasSignal)).toBe(true);
      expect(seen[2]?.url).toContain('/interactions/12345678901234567/tok%2Fwith%2Fslash/callback');
      expect(seen[3]?.url).toContain('/webhooks/12345678901234567/tok%2Fwith%2Fslash/messages/@original');
      expect(editBodyRetired).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('NtfyIntegration buildSubscribeUrl rejects dot/empty topics and poll enforces timeout and 4 MiB streaming cap', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const ntfy = new NtfyIntegration('https://ntfy.example.test');
      expect(() => ntfy.buildSubscribeUrl('')).toThrow(/Invalid ntfy topic/i);
      expect(() => ntfy.buildSubscribeUrl(' , ')).toThrow(/Invalid ntfy topic/i);
      expect(() => ntfy.buildSubscribeUrl('..')).toThrow(/Invalid ntfy topic/i);
      expect(() => ntfy.buildSubscribeUrl('good, ..')).toThrow(/Invalid ntfy topic/i);
      expect(ntfy.buildSubscribeUrl('alpha, beta/sub')).toBe('https://ntfy.example.test/alpha,beta%2Fsub/json');

      // Oversized streaming poll response cancels stream and throws.
      let pollSignal: AbortSignal | null | undefined;
      let streamCancelled = false;
      let chunksPulled = 0;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        pollSignal = init?.signal;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            controller.enqueue(new Uint8Array(1024 * 1024));
          },
          cancel() { streamCancelled = true; },
        });
        return new Response(stream, { status: 200 });
      }) as unknown as typeof fetch;

      await expect(ntfy.poll('alpha')).rejects.toThrow(/exceeded the .* limit/i);
      expect(pollSignal).toBeInstanceOf(AbortSignal);
      expect(streamCancelled).toBe(true);
      expect(chunksPulled).toBeLessThanOrEqual(6);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('Cloudflare normalizeHostname and isLocalHostname preserve IPv6 literals and delegate to isLoopbackHost', () => {
    expect(normalizeHostname('::1')).toBe('::1');
    expect(normalizeHostname('[::1]')).toBe('::1');
    expect(normalizeHostname('[::1]:8443')).toBe('::1');
    expect(normalizeHostname('https://[::1]:8443/path')).toBe('::1');
    expect(normalizeHostname('0:0:0:0:0:0:0:1')).toBe('0:0:0:0:0:0:0:1');
    expect(normalizeHostname('api.example.com:443/v1')).toBe('api.example.com');

    for (const local of ['::1', '[::1]', '[::1]:8443', 'https://[::1]:8443/x', '127.0.0.2', 'sub.localhost', '[::ffff:127.0.0.1]']) {
      expect(isLocalHostname(local), local).toBe(true);
    }
    for (const remote of ['192.168.1.1', 'example.com', '']) {
      expect(isLocalHostname(remote), remote).toBe(false);
    }
  });

  test('credential-probe probeHttp disables redirects, cancels 3xx bodies, and caps body reads at 64 KiB', async () => {
    const originalFetch = globalThis.fetch;
    try {
      const fakeDeps = {
        configManager: {
          get: (key: string) => (key === 'surfaces.ntfy.baseUrl' ? 'https://ntfy.example.test' : undefined),
        },
        secretsManager: { get: async () => null },
        serviceRegistry: { resolveSecret: async () => null },
      } as never;

      // 1. 3xx redirect is not followed and cancels body.
      let observedRedirect: RequestRedirect | undefined;
      let redirectBodyCancelled = false;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        observedRedirect = init?.redirect;
        return new Response(
          new ReadableStream<Uint8Array>({ cancel() { redirectBodyCancelled = true; } }),
          { status: 302, headers: { location: 'https://evil.example/steal' } },
        );
      }) as unknown as typeof fetch;

      const redirectRes = await probeBuiltinCredentials(fakeDeps, 'ntfy');
      expect(observedRedirect).toBe('manual');
      expect(redirectRes.ok).toBe(false);
      expect(redirectRes.probed).toBe(true);
      expect(redirectRes.reason).toMatch(/redirect/i);
      expect(redirectBodyCancelled).toBe(true);

      // 2. Oversized 200 body cancels stream at 64 KiB ceiling.
      let hugeCancelled = false;
      let hugeChunks = 0;
      globalThis.fetch = (async () => new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            hugeChunks += 1;
            controller.enqueue(new TextEncoder().encode('A'.repeat(32 * 1024)));
          },
          cancel() { hugeCancelled = true; },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

      const cappedRes = await probeBuiltinCredentials(fakeDeps, 'ntfy');
      expect(cappedRes.ok).toBe(true);
      expect(hugeCancelled).toBe(true);
      expect(hugeChunks).toBeLessThanOrEqual(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('Google Calendar listGoogleCalendars and listGoogleEvents refuse duplicate pageToken loops and >100 pages with CalendarApiError', async () => {
    const jsonHttpResponse = (payload: unknown) => ({
      status: 200,
      ok: true,
      header: () => null,
      json: async () => payload,
      text: async () => JSON.stringify(payload),
    });

    // 1. Duplicate nextPageToken throws CalendarApiError on both calendars and events.
    const loopingFetch = async () => jsonHttpResponse({ items: [], nextPageToken: 'stuck-token' });

    await expect(listGoogleCalendars(loopingFetch, 'tok')).rejects.toThrow(CalendarApiError);
    await expect(listGoogleEvents(loopingFetch, 'tok', {
      calendarId: 'primary',
      calendarLabel: 'Primary',
      timeMin: '2026-07-01T00:00:00Z',
      timeMax: '2026-07-02T00:00:00Z',
    })).rejects.toThrow(CalendarApiError);

    // 2. Distinct tokens exceeding MAX_PAGES (100) throws CalendarApiError.
    let calendarPage = 0;
    const runawayCalendarsFetch = async () => {
      calendarPage += 1;
      return jsonHttpResponse({ items: [], nextPageToken: `page-${calendarPage}` });
    };
    await expect(listGoogleCalendars(runawayCalendarsFetch, 'tok')).rejects.toThrow(CalendarApiError);
    expect(calendarPage).toBe(100);

    let eventPage = 0;
    const runawayEventsFetch = async () => {
      eventPage += 1;
      return jsonHttpResponse({ items: [], nextPageToken: `ev-page-${eventPage}` });
    };
    await expect(listGoogleEvents(runawayEventsFetch, 'tok', {
      calendarId: 'primary',
      calendarLabel: 'Primary',
      timeMin: '2026-07-01T00:00:00Z',
      timeMax: '2026-07-02T00:00:00Z',
    })).rejects.toThrow(CalendarApiError);
    expect(eventPage).toBe(100);
  });
});
