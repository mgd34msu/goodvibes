// Proves: agents.modelPool maxCostUsdPerMTok filters and diagnoses over-budget candidates; OAuth enforces requireIssuer, rejects omitted-state/bare-code bypasses, and defers HTTP 200 until validation succeeds; the unified contracts VT500 sanitizer strips nested escapes and SGR conceal 8 to fixed point; exported session transcripts are written mode 0o600 without dead HTML fallbacks.
// Red when: Over-budget pool models pass selection, OAuth accepts missing iss or omitted state or sends HTTP 200 before exchange validation, nested ANSI/C1/SGR-8 survives sanitization, or session exports are world/group-readable.

import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ConfigManager } from '../platform/src/platform/config/manager.js';
import {
  captureAgentModelPoolSettings,
  type AgentModelPoolSettings,
} from '../platform/src/platform/config/agent-model-pool-settings.js';
import {
  checkModelPoolCostCap,
  filterModelsByPool,
  filterModelsByPoolWithDiagnostics,
  findMatchingPoolEntry,
  formatModelPoolPromptBlock,
  summarizeModelPool,
  validateModelPoolSelection,
} from '../platform/src/platform/providers/model-pool.js';
import type { ResolvedModelPricing } from '../platform/src/platform/providers/model-pricing.js';
import type { ModelDefinition } from '../platform/src/platform/providers/registry-types.js';
import { ModelTierStore } from '../platform/src/platform/routing/model-tiers.js';
import { createRoutePlanner } from '../platform/src/platform/routing/route-planner.js';
import { withDecisionModelPolicy } from '../platform/src/platform/runtime/decision-policy.js';
import { resolveSpawnModelRouting } from '../platform/src/platform/tools/agent/manager-spawn-preparation.js';
import { AgentSpawnInputError } from '../platform/src/platform/tools/agent/model-routing.js';
import {
  resolveAgentFallbackOrder,
  resolveProviderForAgentRecord,
} from '../platform/src/platform/agents/orchestrator-provider-routing.js';
import type { AgentRecord } from '../platform/src/platform/tools/agent/record.js';
import type { LLMProvider } from '../platform/src/platform/providers/interface.js';
import { classifyLoopbackRedirect } from '../platform/src/platform/google/oauth-loopback.js';
import {
  exchangeOAuthAuthorizationCode,
  OAuthTokenExchangeError,
} from '../platform/src/platform/runtime/auth/oauth-core.js';
import { getBuiltinSubscriptionProvider } from '../platform/src/platform/config/subscription-providers.js';
import { readAuthorizationInput } from '../platform/src/platform/config/subscription-sign-in.js';
import { createOAuthLocalListener } from '../platform/src/platform/config/oauth-local-listener.js';
import { GOOGLE_PROFILE, resolveClientConfig } from '../platform/src/platform/calendar/oauth-providers.js';
import {
  completeAuthCodeFlow,
  parsePastedAuthorization,
  readPastedAuthorization,
} from '../platform/src/platform/calendar/oauth-flow.js';
import { CalendarConnector } from '../platform/src/platform/calendar/calendar-connector.js';
import {
  stripAllAnsi,
  stripDangerousAnsi,
} from '../contracts/src/ansi-sanitize.js';
import {
  CURSOR_MARKER,
  sanitizeTerminalOutput,
  sanitizeTerminalPlainText,
} from '../terminal-shell/src/renderer/inline-renderer.js';
import { createSessionContentCommands } from '../terminal-shell/src/session-content-commands.js';
import { formatTranscript } from '../terminal-shell/src/session-export-format.js';

function makeModel(provider: string, id: string, inputPrice?: number): ModelDefinition {
  return {
    id,
    provider,
    registryKey: `${provider}:${id}`,
    displayName: `${provider}/${id}`,
    description: `${provider} ${id}`,
    capabilities: { toolCalling: true, codeEditing: true, reasoning: true, multimodal: false },
    contextWindow: 200_000,
    selectable: true,
    ...(inputPrice !== undefined ? { pricing: { input: inputPrice, output: inputPrice * 4 } } : {}),
  };
}

function makePricingResolver(prices: Readonly<Record<string, ResolvedModelPricing>>) {
  return (modelRef: string, providerId?: string): ResolvedModelPricing => {
    const key = modelRef.includes(':') ? modelRef : `${providerId ?? ''}:${modelRef}`;
    return prices[key] ?? { status: 'unknown' };
  };
}

function makeMinimalAgentRecord(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-1',
    task: 'test task',
    template: 'default',
    tools: ['read'],
    orchestrationDepth: 1,
    executionProtocol: 'gather-plan-apply',
    reviewMode: 'none',
    communicationLane: 'direct',
    status: 'pending',
    startedAt: 1,
    toolCallCount: 0,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      llmCallCount: 0,
      turnCount: 0,
      reasoningSummaryCount: 0,
    },
    ...overrides,
  };
}

describe('Wave 5B: cost cap, OAuth hardening, unified VT500 ANSI sanitizer, and audit hygiene', () => {
  test('10a: enforces agents.modelPool maxCostUsdPerMTok across pool filter, validation, spawn prep, and orchestrator routing', () => {
    const opus = makeModel('anthropic', 'claude-opus-4-6', 15);
    const sonnet = makeModel('anthropic', 'claude-sonnet-4-6', 3);
    const mini = makeModel('openai', 'gpt-5-mini', 0.25);
    const models = [opus, sonnet, mini];

    const resolveModelPricing = makePricingResolver({
      'anthropic:claude-opus-4-6': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 15, outputPerMTok: 75 } },
      'anthropic:claude-sonnet-4-6': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 3, outputPerMTok: 15 } },
      'openai:gpt-5-mini': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 0.25, outputPerMTok: 2 } },
    });

    const pool = captureAgentModelPoolSettings({
      enabled: true,
      maxCostUsdPerMTok: 5,
      entries: [
        { provider: 'anthropic', model: 'claude-opus-4-6', maxCostUsdPerMTok: 10 },
        { provider: 'anthropic', model: 'claude-sonnet-4-6', allowedEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { provider: 'openai', model: 'gpt-5-mini', maxCostUsdPerMTok: 1 },
      ],
    });

    // Pool filter excludes over-budget opus ($15 > $5) and keeps sonnet ($3) + mini ($0.25)
    const filtered = filterModelsByPool(models, pool, { resolveModelPricing });
    expect(filtered.map((m) => m.registryKey)).toEqual(['anthropic:claude-sonnet-4-6', 'openai:gpt-5-mini']);

    // Also enforces maxCostUsdPerMTok from ModelDefinition.pricing when no external resolver is passed
    expect(filterModelsByPool(models, pool).map((m) => m.registryKey)).toEqual([
      'anthropic:claude-sonnet-4-6',
      'openai:gpt-5-mini',
    ]);

    // Explicit validation rejects over-budget model and defaults past over-budget first entry
    const rejectedExplicit = validateModelPoolSelection(
      pool,
      { provider: 'anthropic', model: 'claude-opus-4-6' },
      { resolveModelPricing },
    );
    expect(rejectedExplicit.allowed).toBe(false);
    expect(rejectedExplicit.reason).toContain('maxCostUsdPerMTok');
    expect(rejectedExplicit.reason).toContain('15.00');

    const defaultPick = validateModelPoolSelection(pool, {}, { resolveModelPricing });
    expect(defaultPick.allowed).toBe(true);
    expect(defaultPick.model).toBe('claude-sonnet-4-6');

    // Summary & prompt block omit over-budget models and report diagnostics when all exceed cap
    const summary = summarizeModelPool(pool, { resolveModelPricing });
    expect(summary.find((s) => s.registryKey === 'anthropic:claude-opus-4-6')?.exceedsCostCap).toBe(true);
    expect(formatModelPoolPromptBlock(summary)).not.toContain('claude-opus-4-6');
    expect(formatModelPoolPromptBlock(summary)).toContain('claude-sonnet-4-6');

    // All candidates exceeding cap surfaces a clear diagnostic everywhere
    const tightPool: AgentModelPoolSettings = {
      enabled: true,
      maxCostUsdPerMTok: 0.1,
      entries: [
        { provider: 'anthropic', model: 'claude-opus-4-6' },
        { provider: 'openai', model: 'gpt-5-mini' },
      ],
    };
    const allExcluded = filterModelsByPoolWithDiagnostics(models, tightPool, { resolveModelPricing });
    expect(allExcluded.models).toEqual([]);
    expect(allExcluded.excludedByCostCap).toHaveLength(2);
    expect(allExcluded.diagnostic).toContain('exceed maxCostUsdPerMTok');
    expect(formatModelPoolPromptBlock(summarizeModelPool(tightPool, { resolveModelPricing }))).toContain('exceed maxCostUsdPerMTok');

    // manager-spawn-preparation rejects over-budget explicit spawn AND all-over-budget pool
    const fakeConfig = (p: AgentModelPoolSettings): Pick<ConfigManager, 'get'> => ({
      get: ((key: string) => (key === 'agents.modelPool' ? p : undefined)) as ConfigManager['get'],
    });
    const fakeRegistry = {
      listModels: () => models,
      resolveModelPricing,
      getCurrentModel: () => opus,
      getForModel: (_id: string) => ({ name: 'stub' } as unknown as LLMProvider),
    };

    expect(() =>
      resolveSpawnModelRouting(
        { mode: 'spawn', task: 't', model: 'anthropic:claude-opus-4-6' },
        fakeConfig(pool),
        fakeRegistry,
      ),
    ).toThrow(/maxCostUsdPerMTok/);

    expect(() =>
      resolveSpawnModelRouting(
        { mode: 'spawn', task: 't' },
        fakeConfig(tightPool),
        fakeRegistry,
      ),
    ).toThrow(/exceed maxCostUsdPerMTok/);

    const okSpawn = resolveSpawnModelRouting(
      { mode: 'spawn', task: 't', model: 'anthropic:claude-sonnet-4-6' },
      fakeConfig(pool),
      fakeRegistry,
    );
    expect(okSpawn.model).toBe('anthropic:claude-sonnet-4-6');

    // orchestrator-provider-routing rejects over-budget explicit record, falls back from over-budget inherited currentModel,
    // filters over-budget fallbacks, and throws diagnostic when all pool candidates exceed cap
    expect(() =>
      resolveProviderForAgentRecord(
        fakeRegistry,
        makeMinimalAgentRecord({ model: 'anthropic:claude-opus-4-6' }),
        { provider: 'anthropic', id: 'claude-opus-4-6', registryKey: 'anthropic:claude-opus-4-6' },
        undefined,
        fakeConfig(pool),
      ),
    ).toThrow(/maxCostUsdPerMTok/);

    const rerouted = resolveProviderForAgentRecord(
      fakeRegistry,
      makeMinimalAgentRecord(),
      { provider: 'anthropic', id: 'claude-opus-4-6', registryKey: 'anthropic:claude-opus-4-6' },
      undefined,
      fakeConfig(pool),
    );
    expect(rerouted.requestedModelId).toBe('anthropic:claude-sonnet-4-6');

    expect(() =>
      resolveProviderForAgentRecord(
        fakeRegistry,
        makeMinimalAgentRecord(),
        { provider: 'anthropic', id: 'claude-opus-4-6', registryKey: 'anthropic:claude-opus-4-6' },
        undefined,
        fakeConfig(tightPool),
      ),
    ).toThrow(/exceed maxCostUsdPerMTok/);

    const filteredFallbacks = resolveAgentFallbackOrder(
      fakeRegistry,
      makeMinimalAgentRecord({
        routing: {
          providerFailurePolicy: 'ordered-fallbacks',
          fallbackModels: ['anthropic:claude-opus-4-6', 'openai:gpt-5-mini'],
        },
      }),
      { provider: 'anthropic', id: 'claude-sonnet-4-6', registryKey: 'anthropic:claude-sonnet-4-6' },
      fakeConfig(pool) as never,
    );
    expect(filteredFallbacks).toEqual(['openai:gpt-5-mini']);

    // Unknown output pricing when input pricing IS known and within maxCostUsdPerMTok must attribute
    // strictly to maxOutputCostUsdPerMTok (not maxCostUsdPerMTok) across validation, filter, and prompt block.
    const partialOutputUnknownModel: ModelDefinition = {
      ...makeModel('openai', 'gpt-unknown-out'),
      pricing: { input: 2, output: Number.NaN },
    };
    const bothCapsPool: AgentModelPoolSettings = {
      enabled: true,
      maxCostUsdPerMTok: 5,
      maxOutputCostUsdPerMTok: 20,
      entries: [{ provider: 'openai', model: 'gpt-unknown-out' }],
    };
    const unknownOutValidation = validateModelPoolSelection(bothCapsPool, {}, { models: [partialOutputUnknownModel] });
    expect(unknownOutValidation.allowed).toBe(false);
    expect(unknownOutValidation.reason).toContain('maxOutputCostUsdPerMTok');
    expect(unknownOutValidation.reason).not.toContain('maxCostUsdPerMTok');

    const unknownOutFilter = filterModelsByPoolWithDiagnostics([partialOutputUnknownModel], bothCapsPool);
    expect(unknownOutFilter.models).toEqual([]);
    expect(unknownOutFilter.diagnostic).toContain('exceed maxOutputCostUsdPerMTok');
    expect(unknownOutFilter.diagnostic).toContain('unknown output pricing');
    expect(unknownOutFilter.diagnostic).not.toContain('maxCostUsdPerMTok');

    const unknownOutPromptBlock = formatModelPoolPromptBlock(
      summarizeModelPool(bothCapsPool, { models: [partialOutputUnknownModel] }),
    );
    expect(unknownOutPromptBlock).toContain('exceed maxOutputCostUsdPerMTok');
    expect(unknownOutPromptBlock).toContain('unknown output pricing');
    expect(unknownOutPromptBlock).not.toContain('maxCostUsdPerMTok');
  });

  test('10b: OAuth enforces requireIssuer on OpenAI & Google/Calendar, removes state bypasses, and defers HTTP 200 until validation passes', async () => {
    // 1. Builtin OpenAI Codex and Google Calendar profiles enforce requireIssuer: true
    const openaiBuiltin = getBuiltinSubscriptionProvider('openai');
    expect(openaiBuiltin?.oauth.issuer).toBe('https://auth.openai.com');
    expect(openaiBuiltin?.oauth.requireIssuer).toBe(true);

    const googleResolved = resolveClientConfig(GOOGLE_PROFILE, { clientId: 'test-google-client' });
    expect(googleResolved.issuer).toBe('https://accounts.google.com');
    expect(googleResolved.requireIssuer).toBe(true);

    // 2. exchangeOAuthAuthorizationCode rejects missing iss when config.requireIssuer === true (even if caller passes requireIssuer: false)
    let caughtOpenAi: unknown;
    try {
      await exchangeOAuthAuthorizationCode(openaiBuiltin!.oauth, {
        code: 'code-1',
        verifier: 'ver-1',
        redirectUri: openaiBuiltin!.oauth.redirectUri,
        requireIssuer: false,
      });
    } catch (err) {
      caughtOpenAi = err;
    }
    expect(caughtOpenAi).toBeInstanceOf(OAuthTokenExchangeError);
    expect((caughtOpenAi as OAuthTokenExchangeError).oauthError).toBe('invalid_issuer');

    // 3. Calendar completeAuthCodeFlow & completeConnectPastedCode enforce requireIssuer and forward iss
    let tokenFetchCalls = 0;
    const fakeCalendarFetch = async () => {
      tokenFetchCalls += 1;
      return {
        ok: true,
        status: 200,
        header: () => null,
        json: async () => ({ access_token: 'tok-1', refresh_token: 'ref-1', expires_in: 3600, token_type: 'Bearer' }),
        text: async () => '',
      };
    };

    await expect(
      completeAuthCodeFlow(
        googleResolved,
        fakeCalendarFetch,
        { code: 'c1', verifier: 'v1', redirectUri: 'http://127.0.0.1/cb', requireIssuer: false },
        1_000,
      ),
    ).rejects.toThrow(/missing required RFC 9207 "iss"/i);
    expect(tokenFetchCalls).toBe(0);

    const memSecrets = new Map<string, string>();
    const connector = new CalendarConnector({
      secrets: {
        get: async (k) => memSecrets.get(k) ?? null,
        set: async (k, v) => { memSecrets.set(k, v); },
        delete: async (k) => { memSecrets.delete(k); },
      },
      fetchImpl: fakeCalendarFetch,
      clock: () => 10_000,
    });
    const pastedStart = await connector.beginConnectPastedCode(googleResolved);
    // Rejects bare code, omitted state, and missing iss
    await expect(connector.completeConnectPastedCode(googleResolved, pastedStart, 'bare-code-123')).rejects.toThrow(/redirect URL|state/i);
    await expect(
      connector.completeConnectPastedCode(
        googleResolved,
        pastedStart,
        `http://127.0.0.1/?code=c1&iss=${encodeURIComponent('https://accounts.google.com')}`,
      ),
    ).rejects.toThrow(/state/i);
    await expect(
      connector.completeConnectPastedCode(
        googleResolved,
        pastedStart,
        `http://127.0.0.1/?code=c1&state=${encodeURIComponent(pastedStart.state)}`,
      ),
    ).rejects.toThrow(/issuer|iss/i);
    expect(tokenFetchCalls).toBe(0);

    // Succeeds when state + iss match
    const connected = await connector.completeConnectPastedCode(
      googleResolved,
      pastedStart,
      `http://127.0.0.1/?code=c1&state=${encodeURIComponent(pastedStart.state)}&iss=${encodeURIComponent('https://accounts.google.com')}`,
    );
    expect(connected.provider).toBe('google');
    expect(tokenFetchCalls).toBeGreaterThanOrEqual(1);

    // 4. Subscription readAuthorizationInput & Calendar readPastedAuthorization reject bare codes & omitted state
    expect(readAuthorizationInput('bare-code-value', 'expected-state').ok).toBe(false);
    expect(readAuthorizationInput('http://localhost:1455/auth/callback?code=abc', 'expected-state').ok).toBe(false);
    expect(readAuthorizationInput('http://localhost:1455/auth/callback?code=abc&state=expected-state', undefined).ok).toBe(false);
    expect(readAuthorizationInput('http://localhost:1455/auth/callback?code=abc&state=wrong', 'expected-state').ok).toBe(false);
    const validSub = readAuthorizationInput(
      'http://localhost:1455/auth/callback?code=abc&state=expected-state&iss=https%3A%2F%2Fauth.openai.com',
      'expected-state',
    );
    expect(validSub).toEqual({ ok: true, code: 'abc', state: 'expected-state', iss: 'https://auth.openai.com' });

    expect(() => readPastedAuthorization('bare-code', 'st1', 'https://accounts.google.com')).toThrow(/redirect URL|state/i);
    expect(() => readPastedAuthorization('http://127.0.0.1/?code=c1&iss=https%3A%2F%2Faccounts.google.com', 'st1', 'https://accounts.google.com')).toThrow(/state/i);
    expect(parsePastedAuthorization('http://127.0.0.1/?code=c1&state=st1&iss=https%3A%2F%2Faccounts.google.com', 'st1', 'https://accounts.google.com')).toEqual({
      code: 'c1',
      state: 'st1',
      iss: 'https://accounts.google.com',
    });

    // 5. oauth-local-listener rejects missing required iss with HTTP 403 (never 200)
    const issListener = await createOAuthLocalListener({
      expectedState: 'st-iss',
      expectedIssuer: 'https://auth.openai.com',
      requireIssuer: true,
    });
    const missingIssRes = await fetch(`${issListener.redirectUri}?code=abc&state=st-iss`);
    expect(missingIssRes.status).toBe(403);
    expect(await missingIssRes.text()).toContain('Authentication failed');
    await expect(issListener.waitForCode()).rejects.toThrow(/missing required RFC 9207 "iss"/i);

    // 6. oauth-local-listener defers HTTP 200 until token exchange / respond() finishes, returning 403 on failed validation
    const failListener = await createOAuthLocalListener({
      expectedState: 'st-fail',
      expectedIssuer: 'https://auth.openai.com',
      requireIssuer: true,
    });
    let responseSettled = false;
    const failFetchPromise = fetch(
      `${failListener.redirectUri}?code=abc&state=st-fail&iss=${encodeURIComponent('https://auth.openai.com')}`,
    ).then((res) => {
      responseSettled = true;
      return res;
    });
    const failCb = await failListener.waitForCode();
    // HTTP response MUST still be held open before respond() is invoked!
    expect(responseSettled).toBe(false);
    failCb.respond({ ok: false, status: 403, message: 'Token exchange rejected by issuer.' });
    const failRes = await failFetchPromise;
    expect(failRes.status).toBe(403);
    expect(await failRes.text()).toContain('Token exchange rejected by issuer.');

    // 7. oauth-local-listener sends HTTP 200 OK only after validation & token exchange succeed
    const okListener = await createOAuthLocalListener({
      expectedState: 'st-ok',
      expectedIssuer: 'https://auth.openai.com',
      requireIssuer: true,
      onCallback: async ({ code, iss }) => {
        expect(code).toBe('good-code');
        expect(iss).toBe('https://auth.openai.com');
        return { ok: true, message: 'Sign-in verified.' };
      },
    });
    const okRes = await fetch(
      `${okListener.redirectUri}?code=good-code&state=st-ok&iss=${encodeURIComponent('https://auth.openai.com')}`,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toContain('Sign-in verified.');
    const okCb = await okListener.waitForCode();
    expect(okCb.code).toBe('good-code');
    expect(okCb.iss).toBe('https://auth.openai.com');
  });

  test('12: unified VT500 ANSI sanitizer strips nested DCS/APC/PM/SOS/OSC/CSI/C1 and SGR conceal 8 to fixed point', () => {
    // Nested / re-assembled escapes (single-pass sanitizers fail these!)
    expect(stripDangerousAnsi('\x1b]\x1b_x\x0752;c;YWJj\x07ok')).toBe('ok');
    expect(stripDangerousAnsi('\x1b[\x1b_x\x078mhidden\x1b[0m')).toBe('hidden\x1b[0m');
    expect(stripDangerousAnsi('\x1bP+q544e\x1b\\ok')).toBe('ok'); // DCS
    expect(stripDangerousAnsi('\x1b_Gpayload\x1b\\ok')).toBe('ok'); // APC
    expect(stripDangerousAnsi('\x1b^private\x1b\\ok')).toBe('ok'); // PM
    expect(stripDangerousAnsi('\x1bXstart\x1b\\ok')).toBe('ok'); // SOS
    expect(stripDangerousAnsi('\x90dcs\x9c\x98sos\x9c\x9epm\x9c\x9fapc\x9c\x9d52;c;YQ==\x07\x9b2Jok')).toBe('ok'); // 8-bit C1 forms
    expect(stripDangerousAnsi('\x1b\x00]52;c;YWJj\x07\x1b\x7f[?1049hok')).toBe('ok'); // VT500 ignored bytes inside ESC

    // SGR conceal 8 variants are dropped while safe SGR colors (including color arg 8) are preserved
    expect(stripDangerousAnsi('\x1b[8msecret\x1b[0m')).toBe('secret\x1b[0m');
    expect(stripDangerousAnsi('\x1b[08msecret\x1b[0m')).toBe('secret\x1b[0m');
    expect(stripDangerousAnsi('\x1b[1;8msecret\x1b[0m')).toBe('secret\x1b[0m');
    expect(stripDangerousAnsi('\x1b[8:1msecret\x1b[0m')).toBe('secret\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38;5;8mgray\x1b[0m')).toBe('\x1b[38;5;8mgray\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38;2;8;10;20mrgb\x1b[0m')).toBe('\x1b[38;2;8;10;20mrgb\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38:2:8:10:20mrgb\x1b[0m')).toBe('\x1b[38:2:8:10:20mrgb\x1b[0m');

    // C0 controls (except \t and \n) and DEL are stripped
    expect(stripDangerousAnsi('a\x08b\rc\x07d\x7fe\tf\ng')).toBe('abcde\tf\ng');

    // inline-renderer shares the exact unified sanitizer: drops SGR conceal 8 & unsafe javascript: OSC 8, keeps safe OSC 8 & CURSOR_MARKER
    expect(sanitizeTerminalOutput('\x1b[8mconcealed\x1b[32mvisible\x1b[0m')).toBe('concealed\x1b[32mvisible\x1b[0m');
    expect(sanitizeTerminalOutput('\x1b]8;;javascript:alert(1)\x07click\x1b]8;;\x07')).toBe('click\x1b]8;;\x07');
    expect(sanitizeTerminalOutput(`\x1b]8;;https://example.com\x07link\x1b]8;;\x07 ${CURSOR_MARKER}`, { preserveCursorMarker: true })).toBe(
      `\x1b]8;;https://example.com\x07link\x1b]8;;\x07 ${CURSOR_MARKER}`,
    );
    expect(sanitizeTerminalPlainText('\x1b[31m\x1bPfoo\x1b\\hello\x1b[0m')).toBe('hello');
    expect(stripAllAnsi('\x1b[38;5;8mplain\x1b[0m')).toBe('plain');
  });

  test('17b: session-content-commands writes exported transcripts with mode 0o600 and dead HTML fallback is removed', async () => {
    // Verify dead renderStandaloneHtmlTranscript fallback is removed from session-export-format.ts
    const formatSrc = readFileSync(
      resolve(import.meta.dir, '../terminal-shell/src/session-export-format.ts'),
      'utf8',
    );
    expect(formatSrc).not.toContain('renderStandaloneHtmlTranscript');
    expect(
      formatTranscript(
        [{ role: 'user', content: 'hi' }],
        'text',
        { markdown: () => [], text: (m) => m.content, role: (m) => m.role },
        { sessionId: 's1' },
      ),
    ).toContain('[USER]');

    // Verify session-content-commands exports files with owner-only 0o600 permissions
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave5b-export-'));
    try {
      const commands = createSessionContentCommands({
        paths: () => ({
          resolveWorkspacePath: (p: string) => resolve(dir, p),
          isWithinWorkingDirectory: (p: string) => p.startsWith(dir),
        }),
        capture: () => [{ role: 'user' as const, content: 'hello private export' }],
        markdown: (msgs) => msgs.map((m) => ({ role: m.role, content: m.content })),
        text: (m) => m.content,
        role: (m) => m.role,
        invalidPath: 'invalid path',
        exported: (count, path) => `exported ${count} to ${path}`,
        failed: (action, error) => `failed ${action}: ${String(error)}`,
      });
      const fakeCtx = {
        session: {
          runtime: { model: 'test-model', provider: 'test-provider', sessionId: 'sess-5b' },
          conversationManager: { title: 'Private Session', getLastUserMessage: () => null, undo: () => false },
        },
        print: () => {},
        renderRequest: () => {},
      };
      for (const [format, filename] of [
        ['markdown', 'out.md'],
        ['text', 'out.txt'],
        ['html', 'out.html'],
      ] as const) {
        const result = await commands.exportConversation(fakeCtx as never, { format, path: filename });
        const writtenPath = join(dir, filename);
        expect(result).toContain(writtenPath);
        const mode = statSync(writtenPath).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('W5-5B-1: strips SGR conceal 8 bypasses using colon subparameters in 38/48/58 while preserving legitimate color args', () => {
    // Bypass attempts with colon subparameter in mode or args must strip the SGR sequence
    expect(stripDangerousAnsi('\x1b[38;5:0;8mHIDDEN\x1b[0m')).toBe('HIDDEN\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38;2:0:0:0;8mHIDDEN\x1b[0m')).toBe('HIDDEN\x1b[0m');
    expect(stripDangerousAnsi('\x1b[48;5:0;8mHIDDEN\x1b[0m')).toBe('HIDDEN\x1b[0m');
    expect(stripDangerousAnsi('\x1b[58;2:0:0:0;8mHIDDEN\x1b[0m')).toBe('HIDDEN\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38;2;0:1;8;0;0mHIDDEN\x1b[0m')).toBe('HIDDEN\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38:2:8:0:0;8mHIDDEN\x1b[0m')).toBe('HIDDEN\x1b[0m');

    // Legitimate 256-color and RGB SGR sequences containing parameter 8 as a color value remain preserved
    expect(stripDangerousAnsi('\x1b[38;5;8mOK\x1b[0m')).toBe('\x1b[38;5;8mOK\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38;2;8;0;0mOK\x1b[0m')).toBe('\x1b[38;2;8;0;0mOK\x1b[0m');
    expect(stripDangerousAnsi('\x1b[38:2:8:0:0mOK\x1b[0m')).toBe('\x1b[38:2:8:0:0mOK\x1b[0m');
  });

  test('W5-5B-2: maxCostUsdPerMTok fails closed for unpriced metered models while allowing local, free, subscription, and zero-priced models', () => {
    const unpricedMetered = makeModel('acme', 'mystery-pro');
    const localModel: ModelDefinition = { ...makeModel('ollama', 'llama3.2:latest'), local: true };
    const freeModel: ModelDefinition = { ...makeModel('openrouter', 'openai/gpt-4o:free'), tier: 'free' };
    const subModel: ModelDefinition = { ...makeModel('openai', 'gpt-5-sub'), tier: 'subscription' };
    const zeroPricedModel = makeModel('custom', 'zero-cost', 0);

    const pool: AgentModelPoolSettings = {
      enabled: true,
      maxCostUsdPerMTok: 1,
      entries: [
        { provider: 'acme', model: 'mystery-pro' },
        { provider: 'ollama', model: 'llama3.2:latest' },
        { provider: 'openrouter', model: 'openai/gpt-4o:free' },
        { provider: 'openai', model: 'gpt-5-sub' },
        { provider: 'custom', model: 'zero-cost' },
      ],
    };

    const resolveModelPricing = makePricingResolver({
      'acme:mystery-pro': { status: 'unknown' },
      'ollama:llama3.2:latest': { status: 'unknown' },
      'openrouter:openai/gpt-4o:free': { status: 'unknown' },
      'openai:gpt-5-sub': { status: 'subscription' },
      'custom:zero-cost': { status: 'priced', source: 'user', rates: { inputPerMTok: 0, outputPerMTok: 0 } },
    });

    // Unpriced metered model fails closed with actionable diagnostic
    const unpricedCheck = checkModelPoolCostCap(pool, pool.entries[0]!, { status: 'unknown' }, unpricedMetered);
    expect(unpricedCheck.withinBudget).toBe(false);
    expect(unpricedCheck.unknownPricing).toBe(true);
    expect(unpricedCheck.reason).toContain('acme:mystery-pro');
    expect(unpricedCheck.reason).toContain('pricing.modelPrices');
    expect(unpricedCheck.reason).toContain('maxCostUsdPerMTok');

    // Local, free, subscription, and explicit $0 models pass under cap
    expect(checkModelPoolCostCap(pool, pool.entries[1]!, { status: 'unknown' }, localModel).withinBudget).toBe(true);
    expect(checkModelPoolCostCap(pool, pool.entries[2]!, { status: 'unknown' }, freeModel).withinBudget).toBe(true);
    expect(checkModelPoolCostCap(pool, pool.entries[3]!, { status: 'subscription' }, subModel).withinBudget).toBe(true);
    expect(checkModelPoolCostCap(pool, pool.entries[4]!, resolveModelPricing('custom:zero-cost', 'custom'), zeroPricedModel).withinBudget).toBe(true);

    // Filter excludes unpriced metered model and retains local/free/subscription/zero-priced models
    const filtered = filterModelsByPoolWithDiagnostics(
      [unpricedMetered, localModel, freeModel, subModel, zeroPricedModel],
      pool,
      { resolveModelPricing },
    );
    expect(filtered.models.map((m) => m.registryKey)).toEqual([
      'ollama:llama3.2:latest',
      'openrouter:openai/gpt-4o:free',
      'openai:gpt-5-sub',
      'custom:zero-cost',
    ]);
    expect(filtered.excludedByCostCap).toHaveLength(1);
    expect(filtered.excludedByCostCap[0]?.unknownPricing).toBe(true);

    // Pool with ONLY unpriced metered model under cap rejects default selection with clear diagnostic
    const unpricedOnlyPool: AgentModelPoolSettings = {
      enabled: true,
      maxCostUsdPerMTok: 5,
      entries: [{ provider: 'acme', model: 'mystery-pro' }],
    };
    const defaultRejected = validateModelPoolSelection(
      unpricedOnlyPool,
      {},
      { resolveModelPricing, models: [unpricedMetered] },
    );
    expect(defaultRejected.allowed).toBe(false);
    expect(defaultRejected.reason).toContain('acme:mystery-pro');
    expect(defaultRejected.reason).toContain('pricing.modelPrices');

    // maxOutputCostUsdPerMTok enforces output rate cap independently of maxCostUsdPerMTok, fails closed on unknown output pricing,
    // and summarizeModelPool falls back to modelDef.pricing when resolveModelPricing is absent or returns unknown.
    const sonnet = makeModel('anthropic', 'claude-sonnet-4-6', 3); // input=3, output=12 via makeModel
    const mini = makeModel('openai', 'gpt-5-mini', 0.25); // input=0.25, output=1
    const unpricedOutputPool = captureAgentModelPoolSettings({
      enabled: true,
      maxCostUsdPerMTok: 5,
      maxOutputCostUsdPerMTok: 10,
      entries: [
        { provider: 'anthropic', model: 'claude-sonnet-4-6' },
        { provider: 'openai', model: 'gpt-5-mini', maxOutputCostUsdPerMTok: 2 },
        { provider: 'acme', model: 'mystery-pro' },
      ],
    });
    const outPricing = makePricingResolver({
      'anthropic:claude-sonnet-4-6': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 3, outputPerMTok: 15 } },
      'openai:gpt-5-mini': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 0.25, outputPerMTok: 2 } },
      'acme:mystery-pro': { status: 'unknown' },
    });

    const sonnetOutCheck = checkModelPoolCostCap(
      unpricedOutputPool,
      unpricedOutputPool.entries[0]!,
      outPricing('anthropic:claude-sonnet-4-6'),
      sonnet,
    );
    expect(sonnetOutCheck.withinBudget).toBe(false);
    expect(sonnetOutCheck.outputPerMTok).toBe(15);
    expect(sonnetOutCheck.maxOutputCostUsdPerMTok).toBe(10);
    expect(sonnetOutCheck.reason).toContain('maxOutputCostUsdPerMTok');

    // Fail closed when output pricing is unknown under maxOutputCostUsdPerMTok-only cap
    const outputOnlyPool: AgentModelPoolSettings = {
      enabled: true,
      maxOutputCostUsdPerMTok: 10,
      entries: [{ provider: 'acme', model: 'mystery-pro' }],
    };
    const unknownOutCheck = checkModelPoolCostCap(outputOnlyPool, outputOnlyPool.entries[0]!, { status: 'unknown' }, unpricedMetered);
    expect(unknownOutCheck.withinBudget).toBe(false);
    expect(unknownOutCheck.unknownPricing).toBe(true);
    expect(unknownOutCheck.reason).toContain('maxOutputCostUsdPerMTok');

    // Filter keeps gpt-5-mini ($2 <= $2) and excludes sonnet ($15 > $10) + unpriced acme
    const filteredOut = filterModelsByPoolWithDiagnostics([sonnet, mini, unpricedMetered], unpricedOutputPool, { resolveModelPricing: outPricing });
    expect(filteredOut.models.map((m) => m.registryKey)).toEqual(['openai:gpt-5-mini']);
    expect(filteredOut.excludedByCostCap).toHaveLength(2);
    expect(filteredOut.excludedByCostCap.find((e) => e.registryKey === 'anthropic:claude-sonnet-4-6')?.outputPerMTok).toBe(15);

    // summarizeModelPool falls back to modelDef.pricing when resolveModelPricing is absent or returns 'unknown'
    const fallbackSummary = summarizeModelPool(
      { enabled: true, entries: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }] },
      { models: [sonnet], resolveModelPricing: () => ({ status: 'unknown' }) },
    );
    expect(fallbackSummary[0]?.pricing).toEqual({ status: 'priced', inputPerMTok: 3, outputPerMTok: 12 });
    const absentResolverSummary = summarizeModelPool(
      { enabled: true, entries: [{ provider: 'anthropic', model: 'claude-sonnet-4-6' }] },
      { models: [sonnet] },
    );
    expect(absentResolverSummary[0]?.pricing).toEqual({ status: 'priced', inputPerMTok: 3, outputPerMTok: 12 });
  });

  test('W5-5B-3: matches colon-bearing pool model IDs and attaches defaultEffort in route-planner', async () => {
    const ollamaModel: ModelDefinition = { ...makeModel('ollama', 'llama3.2:latest'), local: true };
    const openrouterFree: ModelDefinition = { ...makeModel('openrouter', 'openai/gpt-4o:free'), tier: 'free' };
    const pool: AgentModelPoolSettings = {
      enabled: true,
      entries: [
        { provider: 'ollama', model: 'llama3.2:latest', defaultEffort: 'medium', allowedEfforts: ['low', 'medium'] },
        { provider: 'openrouter', model: 'openai/gpt-4o:free', defaultEffort: 'high', allowedEfforts: ['medium', 'high'] },
      ],
    };

    // Matching works with explicit provider, provider-prefixed model, and case-insensitive variants
    expect(findMatchingPoolEntry(pool, 'ollama', 'llama3.2:latest')?.defaultEffort).toBe('medium');
    expect(findMatchingPoolEntry(pool, 'Ollama', 'OLLAMA:LLAMA3.2:LATEST')?.defaultEffort).toBe('medium');
    expect(findMatchingPoolEntry(pool, undefined, 'ollama:llama3.2:latest')?.defaultEffort).toBe('medium');
    expect(findMatchingPoolEntry(pool, 'openrouter', 'openai/gpt-4o:free')?.defaultEffort).toBe('high');
    expect(findMatchingPoolEntry(pool, undefined, 'openrouter:openai/gpt-4o:free')?.defaultEffort).toBe('high');

    const v1 = validateModelPoolSelection(pool, { provider: 'ollama', model: 'llama3.2:latest' }, { models: [ollamaModel] });
    expect(v1.allowed).toBe(true);
    expect(v1.model).toBe('llama3.2:latest');
    expect(v1.reasoningEffort).toBe('medium');

    const v2 = validateModelPoolSelection(pool, { provider: 'openrouter', model: 'openai/gpt-4o:free' }, { models: [openrouterFree] });
    expect(v2.allowed).toBe(true);
    expect(v2.model).toBe('openai/gpt-4o:free');
    expect(v2.reasoningEffort).toBe('high');

    expect(filterModelsByPool([ollamaModel, openrouterFree], pool).map((m) => m.registryKey)).toEqual([
      'ollama:llama3.2:latest',
      'openrouter:openai/gpt-4o:free',
    ]);

    // routeWithoutDecisionModel uses findMatchingPoolEntry and propagates poolEntry.defaultEffort
    const planner = createRoutePlanner({
      catalog: {
        listModels: () => [openrouterFree],
        getConfiguredProviderIds: () => ['openrouter'],
        getContextWindowForModel: () => 128_000,
        resolveModelPricing: () => ({ status: 'unknown' }),
      },
      tiers: new ModelTierStore(),
    });
    const planned = await withDecisionModelPolicy(
      () => 'No Decision Model',
      () => planner.planRoute({
        brief: 'Inspect files',
        purpose: 'subagent',
        modelPool: {
          enabled: true,
          entries: [{ provider: 'OpenRouter', model: 'openrouter:openai/gpt-4o:free', defaultEffort: 'high' }],
        },
      }),
    );
    expect(planned.model).toBe('openrouter:openai/gpt-4o:free');
    expect(planned.reasoningEffort).toBe('high');
  });

  test('W5-5B-4: validates fallbackModels at spawn time, preserves pool default pick, and enforces pool on inherited currentModel without cost cap', () => {
    const opus = makeModel('anthropic', 'claude-opus-4-6', 15);
    const sonnet = makeModel('anthropic', 'claude-sonnet-4-6', 3);
    const mini = makeModel('openai', 'gpt-5-mini', 0.25);
    const foreign = makeModel('gemini', 'gemini-3-pro', 2);
    const models = [opus, sonnet, mini, foreign];

    const resolveModelPricing = makePricingResolver({
      'anthropic:claude-opus-4-6': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 15, outputPerMTok: 75 } },
      'anthropic:claude-sonnet-4-6': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 3, outputPerMTok: 15 } },
      'openai:gpt-5-mini': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 0.25, outputPerMTok: 2 } },
      'gemini:gemini-3-pro': { status: 'priced', source: 'catalog', rates: { inputPerMTok: 2, outputPerMTok: 8 } },
    });

    const cappedPool: AgentModelPoolSettings = {
      enabled: true,
      maxCostUsdPerMTok: 5,
      entries: [
        { provider: 'anthropic', model: 'claude-opus-4-6' },
        { provider: 'anthropic', model: 'claude-sonnet-4-6', defaultEffort: 'medium' },
        { provider: 'openai', model: 'gpt-5-mini' },
      ],
    };

    const uncappedPool: AgentModelPoolSettings = {
      enabled: true,
      entries: [
        { provider: 'anthropic', model: 'claude-sonnet-4-6', allowedEfforts: ['medium'], defaultEffort: 'medium' },
        { provider: 'openai', model: 'gpt-5-mini', allowedEfforts: ['low'], defaultEffort: 'low' },
      ],
    };

    const fakeConfig = (p: AgentModelPoolSettings): Pick<ConfigManager, 'get'> => ({
      get: ((key: string) => (key === 'agents.modelPool' ? p : undefined)) as ConfigManager['get'],
    });
    const fakeRegistry = (current: ModelDefinition) => ({
      listModels: () => models,
      resolveModelPricing,
      getCurrentModel: () => current,
      getForModel: (_id: string) => ({ name: 'stub' } as unknown as LLMProvider),
    });

    // Spawn rejects over-budget fallbackModels (both top-level and routing.fallbackModels)
    expect(() =>
      resolveSpawnModelRouting(
        { mode: 'spawn', task: 't', model: 'anthropic:claude-sonnet-4-6', fallbackModels: ['anthropic:claude-opus-4-6'] },
        fakeConfig(cappedPool),
        fakeRegistry(sonnet),
      ),
    ).toThrow(AgentSpawnInputError);

    expect(() =>
      resolveSpawnModelRouting(
        {
          mode: 'spawn',
          task: 't',
          model: 'anthropic:claude-sonnet-4-6',
          routing: { providerFailurePolicy: 'ordered-fallbacks', fallbackModels: ['gemini:gemini-3-pro'] },
        },
        fakeConfig(uncappedPool),
        fakeRegistry(sonnet),
      ),
    ).toThrow(AgentSpawnInputError);

    // Spawn with omitted model and disallowed currentModel propagates the selected valid pool default
    const defaultSpawn = resolveSpawnModelRouting(
      { mode: 'spawn', task: 't' },
      fakeConfig(cappedPool),
      fakeRegistry(opus),
    );
    expect(defaultSpawn.provider).toBe('anthropic');
    expect(defaultSpawn.model).toBe('anthropic:claude-sonnet-4-6');
    expect(defaultSpawn.resolvedPoolEffort).toBe('medium');

    // Orchestrator enforces pool membership on inherited currentModel EVEN WITHOUT a cost cap
    const reroutedUncapped = resolveProviderForAgentRecord(
      fakeRegistry(foreign),
      makeMinimalAgentRecord(),
      { provider: 'gemini', id: 'gemini-3-pro', registryKey: 'gemini:gemini-3-pro' },
      undefined,
      fakeConfig(uncappedPool),
    );
    expect(reroutedUncapped.requestedModelId).toBe('anthropic:claude-sonnet-4-6');

    // Throws pool diagnostic when no pool entry satisfies effort even without a cost cap
    expect(() =>
      resolveProviderForAgentRecord(
        fakeRegistry(foreign),
        makeMinimalAgentRecord({ reasoningEffort: 'high' }),
        { provider: 'gemini', id: 'gemini-3-pro', registryKey: 'gemini:gemini-3-pro' },
        undefined,
        fakeConfig(uncappedPool),
      ),
    ).toThrow(/not permitted for pool model/i);
  });

  test('W5-5B-5: rejects duplicate state/code and empty expectedState across Google loopback, local listener, subscription sign-in, and calendar OAuth', async () => {
    // Google classifyLoopbackRedirect: empty/whitespace expectedState, duplicate state, duplicate code
    const emptyExpected = classifyLoopbackRedirect(
      'http://127.0.0.1:4321/?state=&code=c1&iss=https%3A%2F%2Faccounts.google.com',
      '',
    );
    expect(emptyExpected.kind).toBe('error');
    const wsExpected = classifyLoopbackRedirect(
      'http://127.0.0.1:4321/?state=%20&code=c1&iss=https%3A%2F%2Faccounts.google.com',
      '   ',
    );
    expect(wsExpected.kind).toBe('error');

    const dupState = classifyLoopbackRedirect(
      'http://127.0.0.1:4321/?state=st1&state=st2&code=c1&iss=https%3A%2F%2Faccounts.google.com',
      'st1',
    );
    expect(dupState.kind).toBe('error');
    if (dupState.kind === 'error') {
      expect(dupState.settlesWait).toBe(false);
    }

    const dupCode = classifyLoopbackRedirect(
      'http://127.0.0.1:4321/?state=st1&code=c1&code=c2&iss=https%3A%2F%2Faccounts.google.com',
      'st1',
    );
    expect(dupCode.kind).toBe('error');

    const whitespaceCode = classifyLoopbackRedirect(
      'http://127.0.0.1:4321/?state=st1&code=%20&iss=https%3A%2F%2Faccounts.google.com',
      'st1',
    );
    expect(whitespaceCode.kind).toBe('error');

    // Subscription readAuthorizationInput rejects duplicate code
    const dupSubCode = readAuthorizationInput(
      'http://localhost:1455/auth/callback?code=a&code=b&state=st1&iss=https%3A%2F%2Fauth.openai.com',
      'st1',
    );
    expect(dupSubCode.ok).toBe(false);

    // Calendar parsePastedAuthorization rejects duplicate code
    expect(() =>
      parsePastedAuthorization(
        'http://127.0.0.1/?code=a&code=b&state=st1&iss=https%3A%2F%2Faccounts.google.com',
        'st1',
        'https://accounts.google.com',
      ),
    ).toThrow(/multiple "code"/i);

    // oauth-local-listener rejects duplicate code with HTTP 400 and rejects waitForCode()
    const dupCodeListener = await createOAuthLocalListener({ expectedState: 'st-dup-code' });
    const dupRes = await fetch(`${dupCodeListener.redirectUri}?code=a&code=b&state=st-dup-code`);
    expect(dupRes.status).toBe(400);
    expect(await dupRes.text()).toContain('Duplicate authorization code');
    await expect(dupCodeListener.waitForCode()).rejects.toThrow(/multiple "code"/i);
  });

  test('W5-5B-6: createOAuthLocalListener onCallback responds cleanly on close() and times out cleanly when stalled', async () => {
    // 1. Calling listener.close() while onCallback is in flight flushes HTTP 403 without hanging the client socket
    let enteredOnCallback: (() => void) | null = null;
    const callbackStarted = new Promise<void>((resolve) => {
      enteredOnCallback = resolve;
    });
    const stalledCloseListener = await createOAuthLocalListener({
      expectedState: 'st-close-inflight',
      onCallback: async () => {
        enteredOnCallback?.();
        return new Promise<void>(() => {});
      },
    });
    const closeFetchPromise = fetch(`${stalledCloseListener.redirectUri}?code=c1&state=st-close-inflight`);
    await callbackStarted;
    stalledCloseListener.close();
    const closeRes = await closeFetchPromise;
    expect(closeRes.status).toBe(403);
    expect(await closeRes.text()).toContain('Authentication did not complete.');
    await expect(stalledCloseListener.waitForCode()).rejects.toThrow(/OAuth listener closed/i);

    // 2. Stalled onCallback times out via responseDeadline with HTTP 500 error HTML and rejects waitForCode()
    const stalledTimeoutListener = await createOAuthLocalListener({
      expectedState: 'st-timeout-inflight',
      timeoutMs: 2_000,
      onCallback: async () => new Promise<void>(() => {}),
    });
    const timeoutRes = await fetch(`${stalledTimeoutListener.redirectUri}?code=c1&state=st-timeout-inflight`);
    expect(timeoutRes.status).toBe(500);
    expect(await timeoutRes.text()).toContain('Timed out completing authentication.');
    await expect(stalledTimeoutListener.waitForCode()).rejects.toThrow(/Timed out completing authentication/i);
  });
});
