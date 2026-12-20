import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DriverUsageLimits } from '@goodvibes/driver-core';
import { classifyCredentialScope } from '@goodvibes/policy';
import { ToolRegistry } from '@goodvibes/tools-core';
import {
  buildPoolSecretKey,
  createInMemoryPoolSecretStore,
  CredentialPoolManager,
  isPoolSecretKey,
  NativeAgentDriver,
} from './index.ts';

function openAiJsonReply(text: string, headers?: Record<string, string>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: text } }],
      usage: { prompt_tokens: 20, completion_tokens: 8 },
    }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json',
        ...(headers ?? {}),
      },
    },
  );
}

describe('CredentialPoolManager & NativeAgentDriver rotation, usageProbe, and history rebuild', () => {
  test('stores slots under provider.pool.<providerId>.<slotId> with daemon-needed scope, excludes browser.secretFill, and never leaks secrets in list/metadata', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gv-cred-pool-'));
    const metadataPath = join(tmpDir, 'pool-meta.json');
    try {
      const store = createInMemoryPoolSecretStore();
      const pool = new CredentialPoolManager({ secretStore: store, metadataPath });

      const slotA = pool.addSlot({
        providerId: 'openai',
        slotId: 'primary',
        label: 'Primary Billing',
        secretValue: 'pool-cred-alpha-secret-001',
        priority: 1,
      });
      const slotB = pool.addSlot({
        providerId: 'openai',
        slotId: 'backup',
        label: 'Backup Billing',
        secretValue: 'pool-cred-beta-secret-002',
        priority: 2,
      });

      const keyA = buildPoolSecretKey('openai', 'primary');
      expect(keyA).toBe('provider.pool.openai.primary');
      expect(store.get(keyA)).toBe('pool-cred-alpha-secret-001');
      expect(store.scopes.get(keyA)).toBe('daemon-needed');

      // Policy scope classification + browser.secretFill exclusion
      expect(classifyCredentialScope(keyA)?.scope).toBe('daemon-needed');
      expect(isPoolSecretKey(keyA)).toBe(true);
      expect(isPoolSecretKey(`goodvibes://secrets/${keyA}`)).toBe(true);
      expect(isPoolSecretKey(`secret://${keyA}`)).toBe(true);
      expect(isPoolSecretKey('site.login.password')).toBe(false);

      // listSlots and disk metadata never contain raw secret values
      const listed = pool.listSlots('openai');
      expect(listed).toHaveLength(2);
      expect(slotA.hasSecret).toBe(true);
      expect(slotB.hasSecret).toBe(true);
      expect(JSON.stringify(listed)).not.toContain('pool-cred-alpha-secret-001');
      expect(JSON.stringify(listed)).not.toContain('pool-cred-beta-secret-002');
      const diskText = readFileSync(metadataPath, 'utf8');
      expect(diskText).not.toContain('pool-cred-alpha-secret-001');
      expect(diskText).not.toContain('pool-cred-beta-secret-002');

      // getAllPoolSecretValues feeds secretValuesProvider redaction
      const secretVals = pool.getAllPoolSecretValues().sort();
      expect(secretVals).toEqual(['pool-cred-alpha-secret-001', 'pool-cred-beta-secret-002']);

      // testSlot probes cleanly and never echoes secret back
      const testRes = await pool.testSlot({
        providerId: 'openai',
        slotId: 'primary',
        testFn: async (secret) => ({
          ok: true,
          statusCode: 200,
          detail: `Verified with ${secret}`,
        }),
      });
      expect(testRes.ok).toBe(true);
      expect(testRes.detail).not.toContain('pool-cred-alpha-secret-001');

      // Manual rotateSlot switches active slot order
      const manualRot = pool.rotateSlot({ providerId: 'openai' });
      expect(manualRot.rotated).toBe(true);
      expect(manualRot.previousSlotId).toBe('primary');
      expect(manualRot.activeSlotId).toBe('backup');

      // removeSlot deletes secret from vault and metadata
      expect(pool.removeSlot('openai', 'primary')).toBe(true);
      expect(store.get(keyA)).toBeUndefined();
      expect(pool.listSlots('openai').map((s) => s.slotId)).toEqual(['backup']);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('preserves sticky per-session slot affinity across turns and rotates instantly on 429/401/403 before fallbackModels', async () => {
    let nowMs = 1_000_000;
    const store = createInMemoryPoolSecretStore();
    const rotationEvents: Array<{
      readonly sessionId: string;
      readonly providerId: string;
      readonly oldSlotId: string;
      readonly newSlotId: string;
    }> = [];
    const pool = new CredentialPoolManager({
      secretStore: store,
      now: () => nowMs,
      baseCooldownMs: 10_000,
      onSlotRotated: (sessionId, providerId, oldSlotId, newSlotId) => {
        rotationEvents.push({ sessionId, providerId, oldSlotId, newSlotId });
      },
    });

    pool.addSlot({ providerId: 'openai', slotId: 'slot-1', secretValue: 'pool-key-one-sticky', priority: 1 });
    pool.addSlot({ providerId: 'openai', slotId: 'slot-2', secretValue: 'pool-key-two-429', priority: 2 });
    pool.addSlot({ providerId: 'openai', slotId: 'slot-3', secretValue: 'pool-key-three-401', priority: 3 });

    const seenAuthHeaders: string[] = [];
    let callCount = 0;
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      credentialPool: pool,
      fallbackModels: ['anthropic/claude-sonnet-4-6'],
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: async (_url, init) => {
        callCount += 1;
        const headers = new Headers(init?.headers);
        const auth = headers.get('authorization') ?? '';
        seenAuthHeaders.push(auth);
        // Turn 1 & Turn 2: slot-1 succeeds (verifying sticky affinity!)
        if (callCount <= 2) {
          return openAiJsonReply(`ok-${callCount}`, {
            'x-ratelimit-limit-requests': '100',
            'x-ratelimit-remaining-requests': '75',
            'x-ratelimit-reset-requests': '30s',
          });
        }
        // Turn 3: slot-1 gets 429 -> instant rotation to slot-2 -> slot-2 gets 401 -> instant rotation to slot-3 -> succeeds!
        if (auth === 'Bearer pool-key-one-sticky') {
          return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
            status: 429,
            headers: { 'content-type': 'application/json', 'retry-after': '15' },
          });
        }
        if (auth === 'Bearer pool-key-two-429') {
          return new Response(JSON.stringify({ error: { message: 'invalid key' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (auth === 'Bearer pool-key-three-401') {
          return openAiJsonReply('recovered-on-slot-3', {
            'x-ratelimit-limit-tokens': '200000',
            'x-ratelimit-remaining-tokens': '150000',
            'x-ratelimit-reset-tokens': '6m0s',
          });
        }
        return new Response('unexpected fallback', { status: 500 });
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess_pool_1',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
    });

    const observedUsageUpdates: DriverUsageLimits[] = [];
    const cbs = {
      onDelta: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onApproval: async () => false,
      onUsageLimitsUpdate: (limits: DriverUsageLimits) => observedUsageUpdates.push(limits),
    };

    const r1 = await session.sendTurn('turn 1', cbs, new AbortController().signal);
    const r2 = await session.sendTurn('turn 2', cbs, new AbortController().signal);
    expect(r1.content).toBe('ok-1');
    expect(r2.content).toBe('ok-2');
    // Sticky affinity: both turns used slot-1!
    expect(seenAuthHeaders.slice(0, 2)).toEqual([
      'Bearer pool-key-one-sticky',
      'Bearer pool-key-one-sticky',
    ]);
    expect(pool.getSessionSlotId('sess_pool_1', 'openai')).toBe('slot-1');

    // Turn 3 triggers 429 on slot-1 -> rotates to slot-2 -> 401 -> rotates to slot-3 -> succeeds without hitting fallbackModels!
    const r3 = await session.sendTurn('turn 3', cbs, new AbortController().signal);
    expect(r3.content).toBe('recovered-on-slot-3');
    expect(seenAuthHeaders).toEqual([
      'Bearer pool-key-one-sticky',
      'Bearer pool-key-one-sticky',
      'Bearer pool-key-one-sticky',
      'Bearer pool-key-two-429',
      'Bearer pool-key-three-401',
    ]);
    expect(pool.getSessionSlotId('sess_pool_1', 'openai')).toBe('slot-3');
    expect(rotationEvents).toEqual([
      { sessionId: 'sess_pool_1', providerId: 'openai', oldSlotId: 'slot-1', newSlotId: 'slot-2' },
      { sessionId: 'sess_pool_1', providerId: 'openai', oldSlotId: 'slot-2', newSlotId: 'slot-3' },
    ]);

    const slotsAfter = pool.listSlots('openai');
    expect(slotsAfter.find((s) => s.slotId === 'slot-1')?.health).toBe('cooldown');
    expect(slotsAfter.find((s) => s.slotId === 'slot-2')?.health).toBe('auth_failed');
    expect(slotsAfter.find((s) => s.slotId === 'slot-3')?.health).toBe('healthy');

    // Header-based usageProbe captured live rate-limit windows across slots!
    expect(observedUsageUpdates.length).toBeGreaterThanOrEqual(3);
    expect(observedUsageUpdates[0]?.windows.some((w) => w.label.includes('openai requests') && w.usedPct === 25)).toBe(true);
    const probed = await driver.probeUsage({ providerId: 'openai' });
    expect(probed.available).toBe(true);
    expect(probed.windows.some((w) => w.label.includes('openai rate limit') && w.label.includes('slot-1') && w.usedPct === 100)).toBe(true);
    expect(probed.windows.some((w) => w.label.includes('openai tokens') && w.label.includes('slot-3') && w.usedPct === 25)).toBe(true);

    // Advance past cooldown -> slot-1 recovers automatically
    nowMs += 30_000;
    expect(pool.listSlots('openai').find((s) => s.slotId === 'slot-1')?.health).toBe('healthy');

    await session.stop();
  });

  test('rotates on 403, invalidates slot-bound Gemini explicit caches on rotation, redacts pool secrets on total failure, and falls back to fallbackModels when pool exhausted', async () => {
    const store = createInMemoryPoolSecretStore();
    const pool = new CredentialPoolManager({ secretStore: store });
    pool.addSlot({ providerId: 'google', slotId: 'g1', secretValue: 'pool-gem-secret-alpha', priority: 1 });
    pool.addSlot({ providerId: 'google', slotId: 'g2', secretValue: 'pool-gem-secret-beta', priority: 2 });

    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      credentialPool: pool,
      env: { OPENAI_API_KEY: 'fallback-openai-cred-val' },
      fallbackModels: ['openai/gpt-4.1'],
      maxRetries: 0,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes('cachedContents')) {
          return Response.json({ name: 'cachedContents/slot-g1-cache', expireTime: new Date(Date.now() + 300_000).toISOString() });
        }
        if (u.includes('generativelanguage.googleapis.com')) {
          const headers = new Headers(init?.headers);
          const key = headers.get('x-goog-api-key') ?? '';
          // Echo key in error body to verify redaction when both Gemini slots fail with 403
          return new Response(
            JSON.stringify({ error: { message: `Forbidden for key ${key}` } }),
            { status: 403, headers: { 'content-type': 'application/json' } },
          );
        }
        // Fallback OpenAI model succeeds
        return openAiJsonReply('fallback-model-recovered', {
          'anthropic-ratelimit-requests-limit': '50',
          'anthropic-ratelimit-requests-remaining': '10',
          'anthropic-ratelimit-requests-reset': '2026-12-20T22:00:00Z',
        });
      },
    });

    // Seed a slot-bound Gemini explicit cache entry for g1 (needs 2 resolveOrCreate calls to pass seenOnce threshold)
    const bigSystem = 'x'.repeat(90_000);
    const baseUrl = 'https://generativelanguage.googleapis.com/v1beta';
    await driver.geminiCache.resolveOrCreate({
      baseUrl,
      apiKey: 'pool-gem-secret-alpha',
      model: 'gemini-2.5-pro',
      systemPrompt: bigSystem,
      fetchImpl: async () =>
        Response.json({ name: 'cachedContents/slot-g1-cache', expireTime: new Date(Date.now() + 300_000).toISOString() }),
    });
    const createdName = await driver.geminiCache.resolveOrCreate({
      baseUrl,
      apiKey: 'pool-gem-secret-alpha',
      model: 'gemini-2.5-pro',
      systemPrompt: bigSystem,
      fetchImpl: async () =>
        Response.json({ name: 'cachedContents/slot-g1-cache', expireTime: new Date(Date.now() + 300_000).toISOString() }),
    });
    expect(createdName).toBe('cachedContents/slot-g1-cache');

    const session = await driver.startSession({
      sessionId: 'sess_gem_rot',
      cwd: '/tmp',
      model: 'google/gemini-2.5-pro',
    });

    const res = await session.sendTurn(
      'run gemini',
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: () => {},
        onApproval: async () => false,
      },
      new AbortController().signal,
    );
    // Pool tried g1 (403) -> rotated to g2 (invalidating g1's Gemini cache!) -> g2 (403) -> fell back to openai/gpt-4.1!
    expect(res.content).toBe('fallback-model-recovered');

    // Confirm g1's cached entry was invalidated by rotation (calling resolveOrCreate now sees miss, not cachedContents/slot-g1-cache)
    let createFetchCalledAfterRotation = false;
    const afterRot = await driver.geminiCache.resolveOrCreate({
      baseUrl,
      apiKey: 'pool-gem-secret-alpha',
      model: 'gemini-2.5-pro',
      systemPrompt: bigSystem,
      fetchImpl: async () => {
        createFetchCalledAfterRotation = true;
        return Response.json({ name: 'cachedContents/fresh', expireTime: new Date(Date.now() + 300_000).toISOString() });
      },
    });
    expect(afterRot).toBeUndefined();
    expect(createFetchCalledAfterRotation).toBe(false);

    // Also verify redaction when ALL slots fail with NO fallback models
    const noFallbackDriver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      credentialPool: pool,
      maxRetries: 0,
      fetchImpl: async (_url, init) => {
        const key = new Headers(init?.headers).get('authorization') ?? '';
        return new Response(`Rejected secret ${key}`, { status: 403 });
      },
    });
    pool.addSlot({ providerId: 'openai', slotId: 'only-bad', secretValue: 'pool-only-secret-leak-check', priority: 1 });
    const badSess = await noFallbackDriver.startSession({
      sessionId: 'sess_redact',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
    });
    let caughtMessage = '';
    try {
      await badSess.sendTurn(
        'fail',
        { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false },
        new AbortController().signal,
      );
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMessage).not.toBe('');
    expect(caughtMessage).not.toContain('pool-only-secret-leak-check');

    await session.stop();
    await badSess.stop();
  });

  test('rebuildSessionHistory replaces live history and invalidates CompactionManager/context edits', async () => {
    const sentMessages: Array<Array<{ role: string; content: string }>> = [];
    const driver = new NativeAgentDriver({
      tools: new ToolRegistry(),
      env: { OPENAI_API_KEY: 'test-key-rebuild' },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
        sentMessages.push(body.messages ?? []);
        return openAiJsonReply('reply');
      },
    });

    const session = await driver.startSession({
      sessionId: 'sess_branch_rebuild',
      cwd: '/tmp',
      model: 'openai/gpt-4.1',
      systemPrompt: 'System instructions',
    });

    await session.sendTurn(
      'branch A message',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false },
      new AbortController().signal,
    );
    const ids = session.getHistoryMessageIds!();
    const userMsg = ids.find((m) => m.role === 'user');
    expect(userMsg).toBeDefined();
    session.addContextEdit!({ operation: 'omit', targetMessageId: userMsg!.id });
    expect(session.getContextEdits!()).toHaveLength(1);

    const rebuilt = driver.rebuildSessionHistory('sess_branch_rebuild', [
      { id: 'b2_u1', role: 'user', content: 'branch B prior user' },
      { id: 'b2_a1', role: 'assistant', content: 'branch B prior assistant' },
    ]);
    expect(rebuilt).toBe(true);
    expect(session.getContextEdits!()).toHaveLength(0);

    await session.sendTurn(
      'branch B next turn',
      { onDelta: () => {}, onToolCall: () => {}, onToolResult: () => {}, onApproval: async () => false },
      new AbortController().signal,
    );
    const secondPayload = sentMessages[1] ?? [];
    expect(secondPayload.some((m) => m.content === 'System instructions')).toBe(true);
    expect(secondPayload.some((m) => m.content === 'branch B prior user')).toBe(true);
    expect(secondPayload.some((m) => m.content === 'branch A message')).toBe(false);

    await session.stop();
  });
});
