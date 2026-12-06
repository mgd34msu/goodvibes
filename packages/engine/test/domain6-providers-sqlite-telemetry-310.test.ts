// Proves: Default ChatResponse token extraction in instrumentedLlmCall, single Copilot instrumentation, Gemini thoughtsTokenCount output accounting, OpenAI Codex SSE response.failed status mapping & malformed JWT 401 auth recovery, Copilot Claude unreplayable-thinking guard & fail-closed unknown-pricing EV check, SQLite WAL + immediate write transactions in memory-vector-store & code-index-db, BigInt OTLP nanosecond timestamps & finite number guards, VirtualModelProvider routingScope recursion fence during prepareRoute, and git env sanitization in worktree-link.
// Red when: Default LLM calls emit zero token metrics/spans, Copilot double-instruments OpenAI-wire calls, Gemini drops thoughtsTokenCount, Codex maps server_error/rate_limit_exceeded to 400 or throws SyntaxError on bad JWT, Copilot Claude warms unreplayable thinking or unknown metered pricing warms open, SqliteVecMemoryIndex skips WAL or fails immediate write transactions, OTLP timestamps lose float64 precision or emit NaN, def.route() can recurse into VirtualModelProvider, or inherited GIT_DIR hijacks worktree-link probing.

import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { instrumentedLlmCall } from '../platform/src/platform/runtime/llm-observability.js';
import {
  installPlatformTracer,
  llmRequestsTotal,
  llmTokensInput,
  llmTokensOutput,
  sseSubscribers,
} from '../platform/src/platform/runtime/metrics.js';
import { createTelemetryEventStream } from '../platform/src/platform/runtime/telemetry/api-stream.js';
import { onSpanEnded, RuntimeTracer } from '../platform/src/platform/runtime/telemetry/tracer.js';
import type { ReadableSpan } from '../platform/src/platform/runtime/telemetry/types.js';
import { SpanKind, SpanStatusCode } from '../platform/src/platform/runtime/telemetry/types.js';
import { GeminiProvider } from '../platform/src/platform/providers/gemini.js';
import { GitHubCopilotProvider } from '../platform/src/platform/providers/github-copilot.js';
import { chatWithOpenAICodex } from '../platform/src/platform/providers/openai-codex.js';
import { ProviderError } from '../platform/src/platform/types/errors.js';
import { PromptCacheWarmer } from '../platform/src/platform/providers/prompt-cache-warming.js';
import { createOrchestratorPromptCacheWarmer } from '../platform/src/platform/core/orchestrator-attachments.js';
import { ConversationManager } from '../platform/src/platform/core/conversation.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import type { ChatRequest, LLMProvider } from '../platform/src/platform/providers/interface.js';
import type { ModelDefinition } from '../platform/src/platform/providers/registry-types.js';
import { MemoryEmbeddingProviderRegistry } from '../platform/src/platform/state/memory-embeddings.js';
import { SqliteVecMemoryIndex } from '../platform/src/platform/state/memory-vector-store.js';
import { createCodeIndexSchema, countIndexedChunks, replaceFileChunks } from '../platform/src/platform/state/code-index-db.js';
import { MEMORY_VECTOR_DIMS } from '../platform/src/platform/state/embedding-dims.js';
import {
  buildOtlpLogDocumentFromRecords,
  buildOtlpMetricDocumentFromState,
} from '../platform/src/platform/runtime/telemetry/api-helpers.js';
import {
  fromOtlpAnyValue,
  ingestExternalTelemetryLogs,
  readExternalTelemetryMetrics,
} from '../platform/src/platform/runtime/telemetry/api-ingest.js';
import { TelemetryTraceIdentities } from '../platform/src/platform/runtime/telemetry/trace-identities.js';
import { buildOtlpMetricsDocumentFromSpans } from '../platform/src/platform/runtime/telemetry/exporters/otlp.js';
import { createRuntimeStore } from '../platform/src/platform/runtime/store/index.js';
import { DecisionRouterProvider, isInsideRoutingScope } from '../platform/src/platform/providers/decision-router.js';
import { createTurnFailover } from '../platform/src/platform/providers/failover.js';
import { VirtualModelProvider } from '../platform/src/platform/providers/virtual-models.js';
import { SQLiteStore } from '../platform/src/platform/state/sqlite-store.js';
import { probeWorktreeLink, probeWorktreeLinkAsync } from '../platform/src/platform/workspace/registration/worktree-link.js';
import { normalizeWorkspaceRoot } from '../platform/src/platform/workspace/registration/resolution.js';
import { createRecorderCaptureOpener, type CaptureChildProcess } from '../platform/src/platform/voice/capture/recorder-source.js';
import { floatSamplesToPcm16 } from '../platform/src/platform/voice/capture/frames.js';
import { createElevenLabsProvider } from '../platform/src/platform/voice/providers/elevenlabs.js';
import { scanHosts } from '../platform/src/platform/discovery/scanner.js';
import { createGoogleProvider } from '../platform/src/platform/voice/providers/google.js';
import { createMicrosoftProvider } from '../platform/src/platform/voice/providers/microsoft.js';
import { createOpenAIProvider } from '../platform/src/platform/voice/providers/openai.js';
import { createVydraProvider } from '../platform/src/platform/voice/providers/vydra.js';
import { MAX_VOICE_AUDIO_BYTES, resolveAudioInput, voiceHttpError, voiceStreamFetch } from '../platform/src/platform/voice/providers/shared.js';
import { AnthropicProvider } from '../platform/src/platform/providers/anthropic.js';
import { createAnthropicVertexClient } from '../platform/src/platform/providers/anthropic-vertex.js';
import { OpenAIProvider } from '../platform/src/platform/providers/openai.js';
import { fetchGeminiModelIds } from '../platform/src/platform/providers/live-model-discovery.js';
import { parseMinorUnits } from '../platform/src/platform/payments/money-parsing.js';
import { readOwnerAmount } from '../platform/src/platform/payments/host/standing-store.js';
import { readRepricedCheckoutInCode } from '../platform/src/platform/payments/checkout-repricing.js';
import { resolveCloudflareGatewayBaseUrl } from '../platform/src/platform/providers/builtin-registry.js';
import { buildArtifactContentPath } from '../platform/src/platform/channels/delivery/shared.js';
import { createMemorySpineRestTransport } from '../platform/src/platform/runtime/memory-spine/rest-transport.js';
import { postSessionSpineClose } from '../platform/src/platform/runtime/session-spine/rest-transport.js';
import { applyImapMessageAction, findSelectedDraftByMessageId } from '../platform/src/platform/email/imap-mailbox-actions.js';
import { SmtpClient } from '../platform/src/platform/email/smtp-client.js';
import type { ImapSession } from '../platform/src/platform/email/imap-session.js';
import { EventEmitter } from 'node:events';

function makeSyntheticCodexToken(accountId: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' }), 'utf8').toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: accountId } }),
    'utf8',
  ).toString('base64url');
  return `${header}.${payload}.unsigned`;
}

function makeTestModel(provider: string, id: string): ModelDefinition {
  return {
    id,
    provider,
    registryKey: `${provider}:${id}`,
    displayName: `${provider}/${id}`,
    description: 'test model',
    contextWindow: 128_000,
    selectable: true,
    capabilities: { toolCalling: true, codeEditing: true, reasoning: true, multimodal: false },
  };
}

describe('v3.10.0 Domain 6: Providers, Routing, Cache Warming, SQLite Vector Stores, Telemetry & Worktrees', () => {
  test('P1-1 & P1-3: instrumentedLlmCall extracts default ChatResponse tokens and GitHubCopilotProvider instruments OpenAI-wire calls once', async () => {
    const endedSpans: ReadableSpan[] = [];
    const tracer = new RuntimeTracer({ scope: 'domain6-test', enabled: true, exporters: [] });
    const unsub = onSpanEnded((span) => endedSpans.push(span));
    installPlatformTracer(tracer);
    try {
      const providerLabel = 'domain6-default-tokens';
      const modelLabel = 'domain6-model-1';
      const beforeInput = llmTokensInput.merged({ provider: providerLabel, model: modelLabel });
      const beforeOutput = llmTokensOutput.merged({ provider: providerLabel, model: modelLabel });

      await instrumentedLlmCall(
        async () => ({
          content: 'hello',
          toolCalls: [],
          usage: {
            inputTokens: 321,
            outputTokens: 123,
            cacheReadTokens: 45,
            cacheWriteTokens: 12,
          },
          stopReason: 'completed' as const,
        }),
        { provider: providerLabel, model: modelLabel },
      );

      const afterInput = llmTokensInput.merged({ provider: providerLabel, model: modelLabel });
      const afterOutput = llmTokensOutput.merged({ provider: providerLabel, model: modelLabel });
      expect(afterInput.count - beforeInput.count).toBe(1);
      expect(afterInput.sum - beforeInput.sum).toBe(321);
      expect(afterOutput.count - beforeOutput.count).toBe(1);
      expect(afterOutput.sum - beforeOutput.sum).toBe(123);

      const llmSpan = endedSpans.find(
        (span) => span.name === 'llm.call' && span.attributes['llm.provider'] === providerLabel,
      );
      expect(llmSpan).toBeDefined();
      expect(llmSpan!.attributes['llm.tokens.input']).toBe(321);
      expect(llmSpan!.attributes['llm.tokens.output']).toBe(123);
      expect(llmSpan!.attributes['llm.tokens.cache_read']).toBe(45);
      expect(llmSpan!.attributes['llm.tokens.cache_write']).toBe(12);

      // P1-3: GitHubCopilotProvider OpenAI-wire call must emit exactly 1 llmRequestsTotal and 1 llm.call span
      const copilotModel = 'gpt-4o-domain6';
      const tempDir = mkdtempSync(join(tmpdir(), 'gv-d6-copilot-'));
      const originalFetch = globalThis.fetch;
      const copilotWireFetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('copilot_internal')) {
          return new Response(
            JSON.stringify({
              token: 'copilot-session-ephemeral',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
              endpoints: { api: 'https://api.individual.githubcopilot.com' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const sse = [
          'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}',
          '',
          'data: {"id":"chatcmpl-1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}',
          '',
          'data: [DONE]',
          '',
        ].join('\n');
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as unknown as typeof fetch;
      globalThis.fetch = copilotWireFetch;
      try {
        const beforeCount = llmRequestsTotal.total({ provider: 'github-copilot', model: copilotModel, status: 'success' });
        const beforeSpans = endedSpans.filter(
          (span) => span.name === 'llm.call' && span.attributes['llm.model'] === copilotModel,
        ).length;

        const copilot = new GitHubCopilotProvider({
          tokenCachePath: join(tempDir, 'copilot.json'),
          token: 'test-copilot-oauth-placeholder',
          fetchFn: copilotWireFetch,
        });
        const response = await copilot.chat({
          model: copilotModel,
          messages: [{ role: 'user', content: 'Say hi' }],
          maxRetries: 0,
        });
        expect(response.content).toBe('hi');

        const afterCount = llmRequestsTotal.total({ provider: 'github-copilot', model: copilotModel, status: 'success' });
        const afterSpans = endedSpans.filter(
          (span) => span.name === 'llm.call' && span.attributes['llm.model'] === copilotModel,
        ).length;
        expect(afterCount - beforeCount).toBe(1);
        expect(afterSpans - beforeSpans).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
        rmSync(tempDir, { recursive: true, force: true });
      }
    } finally {
      unsub();
      installPlatformTracer(null);
    }
  });

  test('P1-2: Gemini SSE parser sums candidatesTokenCount and thoughtsTokenCount into outputTokens', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      const sse = [
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'reasoning...' }] } }],
          usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 250, thoughtsTokenCount: 350 },
        })}`,
        '',
        `data: ${JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Final answer.' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 250, candidatesTokenCount: 120 },
        })}`,
        '',
      ].join('\n');
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }) as unknown as typeof fetch;

    try {
      const provider = new GeminiProvider('test-gemini-placeholder', undefined, undefined, { maxRetries: 0 });
      const res = await provider.chat({
        model: 'gemini-2.5-pro',
        messages: [{ role: 'user', content: 'Compute' }],
      });
      expect(res.content).toBe('Final answer.');
      expect(res.usage.inputTokens).toBe(750);
      expect(res.usage.cacheReadTokens).toBe(250);
      expect(res.usage.outputTokens).toBe(470);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('P1-4: OpenAI Codex maps response.failed codes accurately and throws 401 ProviderError on malformed JWT', async () => {
    const validToken = makeSyntheticCodexToken('acct-codex-test');
    const originalFetch = globalThis.fetch;

    try {
      // 1. server_error -> 503 (retryable when no output delivered)
      let attempts = 0;
      globalThis.fetch = (async () => {
        attempts += 1;
        if (attempts === 1) {
          const failedSse = `data: ${JSON.stringify({
            type: 'response.failed',
            response: { error: { code: 'server_error', message: 'Upstream hiccup' } },
          })}\n\n`;
          return new Response(failedSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        const okSse = [
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Recovered' })}`,
          '',
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 10, output_tokens: 4 } },
          })}`,
          '',
        ].join('\n');
        return new Response(okSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as unknown as typeof fetch;

      const recovered = await chatWithOpenAICodex(validToken, {
        model: 'gpt-5-codex',
        messages: [{ role: 'user', content: 'hi' }],
        maxRetries: 1,
      });
      expect(recovered.content).toBe('Recovered');
      expect(attempts).toBe(2);

      // 2. server_error with maxRetries: 0 surfaces statusCode 503
      globalThis.fetch = (async () => {
        const failedSse = `data: ${JSON.stringify({
          type: 'response.failed',
          response: { error: { code: 'server_error', message: 'Backend down' } },
        })}\n\n`;
        return new Response(failedSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as unknown as typeof fetch;

      let err503: unknown;
      try {
        await chatWithOpenAICodex(validToken, {
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: 'hi' }],
          maxRetries: 0,
        });
      } catch (err) {
        err503 = err;
      }
      expect(err503).toBeInstanceOf(ProviderError);
      expect((err503 as ProviderError).statusCode).toBe(503);

      // 3. rate_limit_exceeded -> 429
      globalThis.fetch = (async () => {
        const failedSse = `data: ${JSON.stringify({
          type: 'response.failed',
          response: { error: { code: 'rate_limit_exceeded', message: 'Slow down' } },
        })}\n\n`;
        return new Response(failedSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as unknown as typeof fetch;

      let err429: unknown;
      try {
        await chatWithOpenAICodex(validToken, {
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: 'hi' }],
          maxRetries: 0,
        });
      } catch (err) {
        err429 = err;
      }
      expect(err429).toBeInstanceOf(ProviderError);
      expect((err429 as ProviderError).statusCode).toBe(429);

      // 4. Explicit client error -> 400
      globalThis.fetch = (async () => {
        const failedSse = `data: ${JSON.stringify({
          type: 'response.failed',
          response: { error: { code: 'invalid_request_error', message: 'Bad input' } },
        })}\n\n`;
        return new Response(failedSse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }) as unknown as typeof fetch;

      let err400: unknown;
      try {
        await chatWithOpenAICodex(validToken, {
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: 'hi' }],
          maxRetries: 0,
        });
      } catch (err) {
        err400 = err;
      }
      expect(err400).toBeInstanceOf(ProviderError);
      expect((err400 as ProviderError).statusCode).toBe(400);

      // 5. Malformed JWT payload -> ProviderError 401 (phase: 'auth') so OAuth refresh triggers
      let jwtErr: unknown;
      try {
        await chatWithOpenAICodex('header.not_valid_json_payload.sig', {
          model: 'gpt-5-codex',
          messages: [{ role: 'user', content: 'hi' }],
          maxRetries: 0,
        });
      } catch (err) {
        jwtErr = err;
      }
      expect(jwtErr).toBeInstanceOf(ProviderError);
      expect((jwtErr as ProviderError).statusCode).toBe(401);
      expect((jwtErr as ProviderError).phase).toBe('auth');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('P1-5: Copilot Claude enforces unreplayable-thinking guard and PromptCacheWarmer fails closed on unknown metered pricing', async () => {
    // 1. Fail-closed EV check when estimateCacheWriteSavingsUsd returns undefined on a metered model
    let meteredPings = 0;
    const meteredWarmer = new PromptCacheWarmer({
      getSettings: () => ({ enabled: true, maxIdleWindowMinutes: 15, intervalMinutes: 4 }),
      getSessionSpendUsd: () => 0,
      getBudgetAlertUsd: () => 0,
      estimatedPingCostUsd: 0.005,
      estimateCacheWriteSavingsUsd: () => undefined,
      sendWarmPing: async () => {
        meteredPings += 1;
        return { sent: true, cacheHit: true };
      },
    });
    try {
      expect(await meteredWarmer.tick()).toEqual({ sent: false, reason: 'negative-ev' });
      expect(meteredPings).toBe(0);
    } finally {
      meteredWarmer.dispose();
    }

    // Control: subscription/free model (ping cost 0) remains allowed even when savings estimator returns undefined
    let freePings = 0;
    const freeWarmer = new PromptCacheWarmer({
      getSettings: () => ({ enabled: true, maxIdleWindowMinutes: 15, intervalMinutes: 4 }),
      getSessionSpendUsd: () => 0,
      getBudgetAlertUsd: () => 0,
      estimatedPingCostUsd: 0,
      estimateCacheWriteSavingsUsd: () => undefined,
      sendWarmPing: async () => {
        freePings += 1;
        return { sent: true, cacheHit: true };
      },
    });
    try {
      expect(await freeWarmer.tick()).toEqual({ sent: true });
      expect(freePings).toBe(1);
    } finally {
      freeWarmer.dispose();
    }

    // 2. Copilot Claude budget_tokens thinking guard (no adapterKind on GitHubCopilotProvider)
    const conv = new ConversationManager();
    conv.addUserMessage('Hello');
    conv.addAssistantMessage('World');
    const copilotRequests: ChatRequest[] = [];
    const copilotStub: LLMProvider = {
      name: 'github-copilot',
      models: ['claude-sonnet-4-5'],
      credentialAuthority: 'subscription',
      async chat(req: ChatRequest) {
        copilotRequests.push(req);
        return {
          content: '',
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 1, cacheReadTokens: 1_900 },
          stopReason: 'completed',
        };
      },
    };
    const copilotClaudeModel: ModelDefinition = {
      ...makeTestModel('github-copilot', 'claude-sonnet-4-5'),
      reasoningEffort: {
        kind: 'budget_tokens',
        values: ['none', 'low', 'medium', 'high'],
        defaultValue: 'medium',
        minBudgetTokens: 1024,
        canDisableReasoning: true,
        source: 'family',
      },
    };
    const fakeConfig = {
      get: (key: string) => {
        if (key === 'provider.promptCacheWarming.enabled') return true;
        if (key === 'provider.reasoningEffort') return 'medium';
        return undefined;
      },
    };
    const fakeRegistry = {
      getCurrentModel: () => copilotClaudeModel,
      getForModel: () => copilotStub,
      resolveModelPricing: () => ({ status: 'subscription' as const }),
      cacheRatios: () => undefined,
    };
    const warmer = createOrchestratorPromptCacheWarmer({
      conversation: conv,
      toolRegistry: new ToolRegistry(),
      getUsage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      getLastInputTokens: () => 4_000,
      getCoreServices: () => ({
        configManager: fakeConfig as unknown as ConfigManager,
        providerRegistry: fakeRegistry as unknown as never,
      }),
      getSystemPrompt: () => 'Static prompt',
    });
    try {
      expect(await warmer.tick()).toEqual({ sent: false, reason: 'unreplayable-thinking' });
      expect(copilotRequests).toHaveLength(0);
    } finally {
      warmer.dispose();
    }
  });

  test('P1-6: SqliteVecMemoryIndex opens in WAL mode and immediate write transactions succeed in memory-vector-store and code-index-db', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-d6-sqlite-'));
    try {
      const vecPath = join(tempDir, 'memory.vec.sqlite');
      const embeddingRegistry = new MemoryEmbeddingProviderRegistry({
        configManager: new ConfigManager({ configDir: join(tempDir, 'config') }),
      });
      const index = new SqliteVecMemoryIndex(vecPath, MEMORY_VECTOR_DIMS, embeddingRegistry);
      await index.init();
      try {
        // Inspect the journal mode directly via a second handle on the same database file
        const probe = new Database(vecPath, { readonly: true });
        try {
          const modeRow = probe.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
          expect(modeRow?.journal_mode.toLowerCase()).toBe('wal');
        } finally {
          probe.close();
        }

        const now = Date.now();
        index.upsert({
          id: 'mem-d6-1',
          cls: 'decision',
          scope: 'project',
          project: 'test-proj',
          summary: 'Use WAL mode for vector index',
          detail: 'Immediate transactions honor busy_timeout.',
          confidence: 95,
          reviewState: 'reviewed',
          provenance: [{ kind: 'file', ref: 'memory-vector-store.ts' }],
          createdAt: now,
          updatedAt: now,
          tags: ['sqlite', 'wal'],
        });
        expect(index.stats().indexedRecords).toBe(1);
        index.delete('mem-d6-1');
        expect(index.stats().indexedRecords).toBe(0);
      } finally {
        index.close();
      }

      // code-index-db replaceFileChunks under .immediate()
      const codeDbPath = join(tempDir, 'code-index.sqlite');
      const codeDb = new Database(codeDbPath);
      try {
        codeDb.run('PRAGMA journal_mode = WAL');
        createCodeIndexSchema(codeDb, true);
        const vec = new Float32Array(MEMORY_VECTOR_DIMS);
        vec[0] = 1;
        replaceFileChunks(
          codeDb,
          'src/demo.ts',
          [
            {
              chunk: {
                chunkId: 'src/demo.ts#0',
                path: 'src/demo.ts',
                lang: 'typescript',
                symbol: 'demo',
                kind: 'function',
                startLine: 1,
                endLine: 10,
                mtimeMs: 1_000,
                fileRevision: 'rev-1',
              },
              embedding: vec,
            },
          ],
          { stampProvider: 'test:embed:1', usePureTsFallback: true },
        );
        expect(countIndexedChunks(codeDb)).toBe(1);

        // Replace with two chunks in a second immediate transaction
        replaceFileChunks(
          codeDb,
          'src/demo.ts',
          [
            {
              chunk: {
                chunkId: 'src/demo.ts#0',
                path: 'src/demo.ts',
                lang: 'typescript',
                symbol: 'demoA',
                kind: 'function',
                startLine: 1,
                endLine: 5,
                mtimeMs: 2_000,
                fileRevision: 'rev-2',
              },
              embedding: vec,
            },
            {
              chunk: {
                chunkId: 'src/demo.ts#1',
                path: 'src/demo.ts',
                lang: 'typescript',
                symbol: 'demoB',
                kind: 'function',
                startLine: 6,
                endLine: 12,
                mtimeMs: 2_000,
                fileRevision: 'rev-2',
              },
              embedding: vec,
            },
          ],
          { usePureTsFallback: true },
        );
        expect(countIndexedChunks(codeDb)).toBe(2);
      } finally {
        codeDb.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('P2-7: OTLP logs/metrics preserve exact BigInt nanosecond timestamps and reject non-finite numbers', () => {
    const exactMs = 1_765_000_000_123;
    const expectedNano = '1765000000123000000';

    const logDoc = buildOtlpLogDocumentFromRecords([
      {
        id: 'ops:TEST:1:1',
        domain: 'ops',
        type: 'TEST',
        timestamp: exactMs,
        severity: 'info',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        sessionId: 'sess-1',
        source: 'test',
        message: 'exact timestamp',
        payload: {},
        attributes: {},
      },
      {
        id: 'ops:TEST:2:2',
        domain: 'ops',
        type: 'TEST',
        timestamp: Number.NaN,
        severity: 'warn',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        sessionId: 'sess-1',
        source: 'test',
        message: 'nan timestamp',
        payload: {},
        attributes: {},
      },
    ]) as { resourceLogs: Array<{ scopeLogs: Array<{ logRecords: Array<{ timeUnixNano: string }> }> }> };

    const logRecords = logDoc.resourceLogs[0]!.scopeLogs[0]!.logRecords;
    expect(logRecords[0]!.timeUnixNano).toBe(expectedNano);
    expect(logRecords[1]!.timeUnixNano).toBe('0');

    const store = createRuntimeStore();
    const state = store.getState();
    const stateWithExactStart = {
      ...state,
      session: { ...state.session, startedAt: exactMs },
    };
    const metricDoc = buildOtlpMetricDocumentFromState(
      stateWithExactStart,
      {
        totalEvents: 1,
        totalErrors: 0,
        totalWarnings: 0,
        totalSpans: 0,
        byDomain: {},
        byEventType: {},
        errorsByCategory: {},
      },
      { inputTokens: 10, outputTokens: 5 },
    ) as {
      resourceMetrics: Array<{
        scopeMetrics: Array<{
          metrics: Array<{ sum?: { dataPoints: Array<{ startTimeUnixNano: string; timeUnixNano: string }> } }>;
        }>;
      }>;
    };
    const dp = metricDoc.resourceMetrics[0]!.scopeMetrics[0]!.metrics[0]!.sum!.dataPoints[0]!;
    expect(dp.startTimeUnixNano).toBe(expectedNano);
    expect(/^\d+$/.test(dp.timeUnixNano)).toBe(true);

    // Non-finite startedAt falls back cleanly without emitting "NaN"
    const nanState = { ...state, session: { ...state.session, startedAt: Number.NaN } };
    const nanMetricDoc = buildOtlpMetricDocumentFromState(
      nanState,
      {
        totalEvents: 1,
        totalErrors: 0,
        totalWarnings: 0,
        totalSpans: 0,
        byDomain: {},
        byEventType: {},
        errorsByCategory: {},
      },
      { inputTokens: 0, outputTokens: 0 },
    );
    expect(JSON.stringify(nanMetricDoc)).not.toContain('NaN');

    // buildOtlpMetricsDocumentFromSpans guards non-finite durationMs
    const badSpan: ReadableSpan = {
      name: 'llm.call',
      kind: SpanKind.CLIENT,
      spanContext: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', isValid: true },
      startTimeMs: Number.NaN,
      endTimeMs: Number.POSITIVE_INFINITY,
      durationMs: Number.NaN,
      attributes: { 'llm.provider': 'openai', 'llm.model': 'gpt-5' },
      events: [],
      status: { code: SpanStatusCode.OK },
      instrumentationScope: 'test',
    };
    const spanMetrics = buildOtlpMetricsDocumentFromSpans([badSpan]);
    const durationMetric = spanMetrics.resourceMetrics[0]!.scopeMetrics[0]!.metrics.find(
      (m) => m.name === 'goodvibes.turn.duration_ms',
    );
    expect(durationMetric).toBeUndefined();

    // fromOtlpAnyValue rejects NaN / Infinity / overflowing int strings
    expect(fromOtlpAnyValue({ doubleValue: Number.NaN })).toBeUndefined();
    expect(fromOtlpAnyValue({ doubleValue: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(fromOtlpAnyValue({ intValue: Number.NEGATIVE_INFINITY })).toBeUndefined();
    expect(fromOtlpAnyValue({ intValue: '9'.repeat(400) })).toBeUndefined();
    expect(fromOtlpAnyValue({ arrayValue: { values: [{ doubleValue: 1 }, { doubleValue: Number.NaN }] } })).toBeUndefined();
    expect(fromOtlpAnyValue({ doubleValue: 42.5 })).toBe(42.5);
    expect(fromOtlpAnyValue({ intValue: '123' })).toBe(123);

    // readExternalTelemetryMetrics drops non-finite data points and sanitizes non-finite numeric fields
    const sanitizedMetrics = readExternalTelemetryMetrics({
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: 'ext.gauge',
                  gauge: {
                    dataPoints: [
                      { asDouble: Number.NaN, timeUnixNano: '1000' },
                      { asDouble: 12.5, timeUnixNano: '2000' },
                    ],
                  },
                },
                {
                  name: 'ext.all_bad',
                  sum: {
                    dataPoints: [{ asDouble: Number.POSITIVE_INFINITY }],
                  },
                },
                {
                  name: 'ext.hist.bad_bounds',
                  histogram: {
                    dataPoints: [
                      {
                        count: '2',
                        sum: 12,
                        min: 1,
                        max: 11,
                        explicitBounds: [1, Number.NaN, 10],
                        bucketCounts: ['1', '1', '0', '0'],
                      },
                    ],
                  },
                },
                {
                  name: 'ext.hist.ok',
                  histogram: {
                    dataPoints: [
                      {
                        count: '2',
                        sum: 12,
                        min: 1,
                        max: 11,
                        explicitBounds: [1, 10],
                        bucketCounts: ['1', '1', '0'],
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(sanitizedMetrics.map((m) => m['name'])).toEqual(['ext.gauge', 'ext.hist.ok']);
    const gaugePoints = (sanitizedMetrics[0]!['gauge'] as { dataPoints: Array<{ asDouble: number; timeUnixNano: string }> }).dataPoints;
    expect(gaugePoints).toEqual([{ asDouble: 12.5, timeUnixNano: '2000' }]);
    const histPoint = (sanitizedMetrics[1]!['histogram'] as { dataPoints: Array<Record<string, unknown>> }).dataPoints[0]!;
    expect(histPoint['sum']).toBe(12);
    expect(histPoint['min']).toBe(1);
    expect(histPoint['max']).toBe(11);
    expect(histPoint['explicitBounds']).toEqual([1, 10]);
  });

  test('P2-8: VirtualModelProvider.prepareRoute runs def.route() inside routingScope to block recursive routing', async () => {
    const targetModel = makeTestModel('stub', 'target-1');
    const targetProvider: LLMProvider = {
      name: 'stub',
      models: ['target-1'],
      credentialAuthority: 'anonymous',
      async chat() {
        return {
          content: 'routed ok',
          toolCalls: [],
          usage: { inputTokens: 10, outputTokens: 5 },
          stopReason: 'completed',
        };
      },
    };

    const virtualProvider = new VirtualModelProvider('virtual', {
      resolveTarget: () => ({ provider: targetProvider, model: targetModel }),
      listModels: () => [targetModel],
    });

    let observedInsideScope = false;
    virtualProvider.addDefinition({
      id: 'recursive-router',
      async route(ctx) {
        observedInsideScope = isInsideRoutingScope();
        await virtualProvider.prepareRoute({ modelId: 'recursive-router', messages: [...ctx.messages] });
        return { provider: 'stub', model: 'target-1' };
      },
    });

    await expect(
      virtualProvider.prepareRoute({
        modelId: 'recursive-router',
        messages: [{ role: 'user', content: 'trigger recursion' }],
      }),
    ).rejects.toThrow('Nested virtual model routes are forbidden.');
    expect(observedInsideScope).toBe(true);
    expect(isInsideRoutingScope()).toBe(false);

    // Control: normal non-recursive VirtualModelProvider.chat() succeeds end-to-end
    let normalSawScope = false;
    virtualProvider.addDefinition({
      id: 'normal-router',
      route() {
        normalSawScope = isInsideRoutingScope();
        return { provider: 'stub', model: 'target-1' };
      },
    });
    const chatRes = await virtualProvider.chat({
      model: 'normal-router',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(normalSawScope).toBe(true);
    expect(chatRes.content).toBe('routed ok');
    expect(isInsideRoutingScope()).toBe(false);
  });

  test('P2-9: worktree-link strips inherited GIT_DIR and resolves the actual linked worktree main root', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-d6-wt-'));
    const savedGitDir = process.env['GIT_DIR'];
    const savedGitWorkTree = process.env['GIT_WORK_TREE'];
    const savedGitCommonDir = process.env['GIT_COMMON_DIR'];
    const savedGitIndexFile = process.env['GIT_INDEX_FILE'];
    try {
      const repoA = join(tempDir, 'repo-a');
      const repoB = join(tempDir, 'repo-b');
      const wtA = join(tempDir, 'wt-a');
      const gitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      };
      delete gitEnv['GIT_DIR'];
      delete gitEnv['GIT_WORK_TREE'];
      delete gitEnv['GIT_COMMON_DIR'];
      delete gitEnv['GIT_INDEX_FILE'];

      const runGit = (args: string[], cwd?: string) => {
        const res = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf-8' });
        if (res.status !== 0) {
          throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
        }
      };

      runGit(['init', repoA]);
      writeFileSync(join(repoA, 'README.md'), 'repo a\n');
      runGit(['add', 'README.md'], repoA);
      runGit(['commit', '-m', 'init a'], repoA);
      runGit(['worktree', 'add', '-b', 'wt-branch', wtA], repoA);

      runGit(['init', repoB]);
      writeFileSync(join(repoB, 'README.md'), 'repo b\n');
      runGit(['add', 'README.md'], repoB);
      runGit(['commit', '-m', 'init b'], repoB);

      // Poison process.env with repoB's git variables (simulating invocation from a git hook or outer repo)
      process.env['GIT_DIR'] = join(repoB, '.git');
      process.env['GIT_WORK_TREE'] = repoB;
      process.env['GIT_COMMON_DIR'] = join(repoB, '.git');
      process.env['GIT_INDEX_FILE'] = join(repoB, '.git', 'index');

      const expectedMainRoot = normalizeWorkspaceRoot(realpathSync(repoA));
      expect(probeWorktreeLink(wtA)).toEqual({ mainWorktreeRoot: expectedMainRoot });
      expect(await probeWorktreeLinkAsync(wtA)).toEqual({ mainWorktreeRoot: expectedMainRoot });
    } finally {
      if (savedGitDir === undefined) delete process.env['GIT_DIR']; else process.env['GIT_DIR'] = savedGitDir;
      if (savedGitWorkTree === undefined) delete process.env['GIT_WORK_TREE']; else process.env['GIT_WORK_TREE'] = savedGitWorkTree;
      if (savedGitCommonDir === undefined) delete process.env['GIT_COMMON_DIR']; else process.env['GIT_COMMON_DIR'] = savedGitCommonDir;
      if (savedGitIndexFile === undefined) delete process.env['GIT_INDEX_FILE']; else process.env['GIT_INDEX_FILE'] = savedGitIndexFile;
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test('Round-2 Track B: SQLite busy_timeout before initial queries, DecisionRouter/VirtualModel routingScope & state ordering, OTLP hardening, multi-hop failover, and LLM observability span guards', async () => {
    // 1. SQLiteStore sets PRAGMA busy_timeout = 5000 BEFORE initial queries & validateCurrentSchema (prior to adoptSqliteDatabase).
    const tempDir = mkdtempSync(join(tmpdir(), 'gv-d6-r2-sqlite-'));
    try {
      const dbPath = join(tempDir, 'state.sqlite');
      const seed = new Database(dbPath, { create: true });
      try {
        seed.run('CREATE TABLE items (id TEXT PRIMARY KEY)');
        seed.run('PRAGMA user_version = 1');
      } finally {
        seed.close();
      }
      let busyTimeoutBeforeAdopt: number | undefined;
      const store = new SQLiteStore(dbPath);
      await store.init(
        (db) => { db.run('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY)'); },
        {
          schemaVersion: 1,
          validateCurrentSchema: (db) => {
            if (busyTimeoutBeforeAdopt === undefined) {
              busyTimeoutBeforeAdopt = Number(db.exec('PRAGMA busy_timeout')[0]?.values[0]?.[0] ?? 0);
            }
          },
        },
      );
      store.close();
      expect(busyTimeoutBeforeAdopt).toBe(5000);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }

    // 2. DecisionRouterProvider runs classify() inside routingScope, and VirtualModelProvider validates target BEFORE writing routeState using canonicalId.
    const concreteModel = makeTestModel('stub', 'ok-1');
    const concreteProvider: LLMProvider = {
      name: 'stub',
      models: ['ok-1'],
      credentialAuthority: 'anonymous',
      async chat() {
        return { content: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'completed' };
      },
    };
    let classifySawRoutingScope = false;
    const router = new DecisionRouterProvider({
      settings: () => ({
        initialContextChars: 1024,
        expandedContextChars: 2048,
        categories: {
          general: { description: 'general', target: { provider: 'stub', model: 'ok-1' } },
          coding: { description: 'coding', target: { provider: 'stub', model: 'ok-1' } },
        },
      }),
      resolveTarget: () => ({ provider: concreteProvider, model: concreteModel }),
      capturePort: () => ({
        assertCurrent: () => {},
        port: {
          model: 'test-judge',
          async ask() {
            classifySawRoutingScope = isInsideRoutingScope();
            return {
              decisionId: 'dec-1',
              model: 'test-judge',
              requestedModel: 'test-judge',
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req-1',
              answers: {
                pick: { type: 'choice', choice: 'general', confidence: 0.99, probabilities: { general: 0.99, coding: 0.01 } },
                fits_0: { type: 'noul', noul: 0.99 },
                fits_1: { type: 'noul', noul: 0.01 },
              },
            } as never;
          },
        },
      }),
    });
    await router.prepare({ messages: [{ role: 'user', content: 'hello' }] });
    expect(classifySawRoutingScope).toBe(true);
    expect(isInsideRoutingScope()).toBe(false);

    const writtenStates: Array<{ id: string; state: Record<string, unknown> }> = [];
    const customPrepareRouteProvider: LLMProvider = {
      name: 'custom-router',
      models: ['auto'],
      credentialAuthority: 'anonymous',
      async chat() {
        return { content: 'never', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'completed' };
      },
      prepareRoute: async () => { throw new Error('should never be invoked'); },
    };
    const vm = new VirtualModelProvider('virtual', {
      resolveTarget: (t) => {
        if (t.provider === 'decision-router') return { provider: router, model: makeTestModel('decision-router', 'auto') };
        if (t.provider === 'custom-router') return { provider: customPrepareRouteProvider, model: makeTestModel('custom-router', 'auto') };
        return { provider: concreteProvider, model: concreteModel };
      },
      listModels: () => [concreteModel],
      writeRouteState: (id, state) => { writtenStates.push({ id, state }); },
    });
    vm.addDefinition({
      id: '  padded-router  ',
      route(ctx) {
        ctx.setRouteState({ step: 1 });
        return { provider: 'decision-router', model: 'auto' };
      },
    });
    await expect(vm.prepareRoute({ modelId: 'padded-router', messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow(/cannot route to another virtual model/i);
    // State MUST NOT have been written when routing target was rejected!
    expect(writtenStates).toEqual([]);

    vm.addDefinition({
      id: '  good-router  ',
      route(ctx) {
        ctx.setRouteState({ step: 2 });
        return { provider: 'stub', model: 'ok-1' };
      },
    });
    const prepared = await vm.prepareRoute({ modelId: 'good-router', messages: [{ role: 'user', content: 'hi' }] });
    expect(prepared.info.category).toBe('good-router');
    expect(writtenStates).toEqual([{ id: 'good-router', state: { step: 2 } }]);

    // 3. OTLP ingest hardening: >30-digit timeUnixNano, string "NaN"/"Infinity", bad histogram/summary points, depth > 16, prototype-pollution keys.
    const capturedLogs: Array<{ timestamp: number; attributes: Record<string, unknown> }> = [];
    const traceIds = new TelemetryTraceIdentities();
    ingestExternalTelemetryLogs({
      payload: {
        resourceLogs: [{
          scopeLogs: [{
            logRecords: [{
              timeUnixNano: '9'.repeat(35),
              body: { stringValue: 'huge-ts' },
              attributes: [
                { key: '__proto__', value: { stringValue: 'polluted' } },
                { key: 'constructor', value: { stringValue: 'polluted' } },
                { key: 'prototype', value: { stringValue: 'polluted' } },
                { key: 'safe.key', value: { stringValue: 'ok' } },
              ],
            }],
          }],
        }],
      },
      traceIdentities: traceIds,
      appendRecord: (rec) => { capturedLogs.push({ timestamp: rec.timestamp, attributes: rec.attributes }); },
      recordEvent: () => {},
      nextSequence: () => 1,
    });
    expect(capturedLogs).toHaveLength(1);
    expect(Number.isFinite(capturedLogs[0]!.timestamp)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(capturedLogs[0]!.attributes, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(capturedLogs[0]!.attributes, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(capturedLogs[0]!.attributes, 'prototype')).toBe(false);
    expect(capturedLogs[0]!.attributes['safe.key']).toBe('ok');

    let deepObj: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 25; i++) deepObj = { nested: deepObj };
    const hardenedMetrics = readExternalTelemetryMetrics({
      resourceMetrics: [{
        scopeMetrics: [{
          metrics: [
            { name: 'm.str_nan', gauge: { dataPoints: [{ asDouble: 'NaN' }, { asDouble: 'Infinity' }, { asDouble: '-Infinity' }] } },
            { name: 'm.bad_sum', histogram: { dataPoints: [{ count: '1', sum: 'NaN', explicitBounds: [1], bucketCounts: ['1', '0'] }] } },
            { name: 'm.bad_buckets', histogram: { dataPoints: [{ count: '1', explicitBounds: [1], bucketCounts: ['1', 'Infinity'] }] } },
            { name: 'm.bad_summary', summary: { dataPoints: [{ count: '1', quantileValues: [{ quantile: 0.99, value: 'NaN' }] }] } },
            { name: 'm.deep', gauge: { dataPoints: [{ asDouble: 5, extra: deepObj }] } },
          ],
        }],
      }],
    });
    expect(hardenedMetrics.map((m) => m['name'])).toEqual(['m.deep']);

    // 4. Multi-hop failover notification keeps originalRegistryKey on hop 2+.
    const modelA = makeTestModel('p1', 'm-a');
    const modelB = makeTestModel('p2', 'm-b');
    const modelC = makeTestModel('p3', 'm-c');
    let current = modelA;
    const notices: string[] = [];
    const failover = createTurnFailover({
      registry: {
        listModels: () => [modelA, modelB, modelC],
        tryGet: (name) => ({ name, models: [], credentialAuthority: 'anonymous', isConfigured: () => true, chat: async () => ({ content: '', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'completed' }) }),
      },
      fallbackOrder: () => ['p2:m-b', 'p3:m-c'],
      current: () => current,
      switchTo: (choice) => { current = [modelA, modelB, modelC].find((m) => m.registryKey === choice.registryKey)!; },
      notify: (line) => { notices.push(line); },
    });
    expect(failover(new ProviderError('down 1', 503))).toBe(true);
    expect(failover(new ProviderError('down 2', 503))).toBe(true);
    expect(notices[1]).toContain('p2:m-b -> p3:m-c');
    expect(notices[1]).toContain('the next turn starts on p1:m-a again.');

    // 5. instrumentedLlmCall omits tokens block when all extracted tokens are invalid, and still ends span if isHandover throws.
    const endedSpans: ReadableSpan[] = [];
    const tracer = new RuntimeTracer({ scope: 'domain6-r2-obs', enabled: true, exporters: [] });
    const unsub = onSpanEnded((span) => endedSpans.push(span));
    installPlatformTracer(tracer);
    try {
      await instrumentedLlmCall(
        async () => ({ ok: true }),
        {
          provider: 'obs-invalid-tokens',
          model: 'm1',
          extractTokens: () => ({ inputTokens: Number.NaN, outputTokens: -5 }),
        },
      );
      const invalidTokSpan = endedSpans.find((s) => s.attributes['llm.provider'] === 'obs-invalid-tokens');
      expect(invalidTokSpan).toBeDefined();
      expect(invalidTokSpan!.attributes['llm.tokens.input']).toBeUndefined();
      expect(invalidTokSpan!.attributes['llm.tokens.output']).toBeUndefined();

      await expect(
        instrumentedLlmCall(
          async () => ({ ok: true }),
          {
            provider: 'obs-handover-throw',
            model: 'm2',
            isHandover: () => { throw new Error('handover check boom'); },
          },
        ),
      ).rejects.toThrow('handover check boom');
      const handoverSpan = endedSpans.find((s) => s.attributes['llm.provider'] === 'obs-handover-throw');
      expect(handoverSpan).toBeDefined();
      expect(handoverSpan!.status.code).toBe(SpanStatusCode.ERROR);
    } finally {
      unsub();
      installPlatformTracer(null);
    }
  });

  test('R3 Track B: GeminiProvider.embed top-level outputDimensionality + encoded model, OTLP fromOtlpAnyValue depth cap, and DecisionRouterProvider virtual-target rejection + non-poisoned turn cache', async () => {
    // 1. GeminiProvider.embed sends top-level outputDimensionality (not embedContentConfig) and encodes model path segment.
    const originalFetch = globalThis.fetch;
    const embedCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      embedCalls.push({ url, body });
      return new Response(JSON.stringify({ embedding: { values: [0.25, 0.75] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    try {
      const gemini = new GeminiProvider('test-gemini-placeholder', undefined, undefined, { maxRetries: 0 });
      const embedded = await gemini.embed({
        model: 'models/gemini-embedding-001',
        text: 'hello embeddings',
        dimensions: 256,
        usage: 'query',
      });
      expect(embedded.dimensions).toBe(2);
      expect(embedCalls).toHaveLength(1);
      expect(embedCalls[0]!.url).toContain('/models/models%2Fgemini-embedding-001:embedContent');
      expect(embedCalls[0]!.body['outputDimensionality']).toBe(256);
      expect(embedCalls[0]!.body['embedContentConfig']).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 2. OTLP fromOtlpAnyValue caps recursion depth at 32 without overflowing the stack.
    let nestedAny: Record<string, unknown> = { stringValue: 'leaf' };
    for (let i = 0; i < 40; i += 1) {
      nestedAny = { arrayValue: { values: [nestedAny] } };
    }
    expect(fromOtlpAnyValue(nestedAny)).toBeUndefined();
    expect(fromOtlpAnyValue({ arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } })).toEqual(['a', 'b']);

    // 3. DecisionRouterProvider rejects targets with prepareRoute (virtual providers) and never poisons turn-cache hits
    //    with the first caller's aborted AbortSignal.
    const concreteModel = makeTestModel('concrete', 'ok-1');
    const concreteProvider: LLMProvider = {
      name: 'concrete',
      models: ['ok-1'],
      credentialAuthority: 'anonymous',
      isConfigured: () => true,
      async chat() {
        return { content: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'completed' };
      },
    };
    const virtualTargetProvider: LLMProvider = {
      name: 'other-virtual',
      models: ['auto'],
      credentialAuthority: 'anonymous',
      isConfigured: () => true,
      async chat() {
        return { content: 'never', toolCalls: [], usage: { inputTokens: 0, outputTokens: 0 }, stopReason: 'completed' };
      },
      prepareRoute: async () => { throw new Error('must not be invoked'); },
    };

    const virtualGeneralRouter = new DecisionRouterProvider({
      settings: () => ({
        categories: {
          general: { description: 'General', target: { provider: 'other-virtual', model: 'auto' } },
        },
      }),
      resolveTarget: () => ({ provider: virtualTargetProvider, model: makeTestModel('other-virtual', 'auto') }),
    });
    expect(virtualGeneralRouter.isConfigured()).toBe(false);
    await expect(
      virtualGeneralRouter.prepare({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toThrow(/virtual provider/i);

    // Non-poisoned turn cache: Caller 1 prepares turn T1, then Caller 1's signal aborts; Caller 2 hits cache for T1 cleanly.
    let classifyCalls = 0;
    const cachedRouter = new DecisionRouterProvider({
      settings: () => ({
        categories: {
          general: { description: 'General', target: { provider: 'concrete', model: 'ok-1' } },
        },
      }),
      resolveTarget: () => ({ provider: concreteProvider, model: concreteModel }),
      capturePort: () => ({
        assertCurrent: () => {},
        port: {
          model: 'test-judge',
          async ask() {
            classifyCalls += 1;
            return {
              decisionId: `dec-${classifyCalls}`,
              model: 'test-judge',
              requestedModel: 'test-judge',
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: `req-${classifyCalls}`,
              answers: {
                pick: { type: 'choice', choice: 'general', confidence: 0.99, probabilities: { general: 0.99 } },
                fits_0: { type: 'noul', noul: 0.99 },
              },
            } as never;
          },
        },
      }),
    });

    const caller1Abort = new AbortController();
    const caller2Abort = new AbortController();
    const sharedCtx = { sessionId: 'sess-cache', turnId: 'turn-1' };
    const prepared1 = await cachedRouter.prepare({
      messages: [{ role: 'user', content: 'first caller' }],
      context: sharedCtx,
      signal: caller1Abort.signal,
    });
    expect(prepared1.provider.name).toBe('concrete');

    // First caller aborts AFTER caching the prepared route!
    caller1Abort.abort(new Error('caller 1 cancelled'));
    expect(() => prepared1.assertCurrent()).toThrow();

    // Second caller hits the cached turn with a live signal -> MUST succeed and assertCurrent() checks caller 2!
    const prepared2 = await cachedRouter.prepare({
      messages: [{ role: 'user', content: 'second caller' }],
      context: sharedCtx,
      signal: caller2Abort.signal,
    });
    expect(prepared2.provider.name).toBe('concrete');
    expect(() => prepared2.assertCurrent()).not.toThrow();
    // Aborting caller 2 makes prepared2.assertCurrent() throw caller 2's error.
    caller2Abort.abort(new Error('caller 2 cancelled'));
    expect(() => prepared2.assertCurrent()).toThrow(/caller 2 cancelled/);
  });

  test('R4 Track B: OTLP signal prototype-key & count/zeroCount guards, odd-byte PCM chunk alignment, and voiceStreamFetch abort listener cleanup', async () => {
    // 1. OTLP sanitizeExternalMetricSignal strips __proto__/constructor/prototype and rejects non-finite count/zeroCount.
    const rawPayload = JSON.parse(
      JSON.stringify({
        resourceMetrics: [{
          scopeMetrics: [{
            metrics: [
              {
                name: 'm.proto_signal',
                histogram: JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"aggregationTemporality":2,"dataPoints":[{"count":"3","sum":9,"explicitBounds":[1],"bucketCounts":["1","2"]}]}'),
              },
              {
                name: 'm.nan_count',
                histogram: {
                  dataPoints: [{ count: 'NaN', sum: 1, explicitBounds: [1], bucketCounts: ['1', '0'] }],
                },
              },
              {
                name: 'm.inf_zerocount',
                exponentialHistogram: {
                  dataPoints: [{ count: '2', zeroCount: 'Infinity', sum: 1 }],
                },
              },
              {
                name: 'm.valid_exp',
                exponentialHistogram: {
                  dataPoints: [{ count: '2', zeroCount: '1', sum: 4 }],
                },
              },
            ],
          }],
        }],
      }),
    ) as Record<string, unknown>;

    const parsed = readExternalTelemetryMetrics(rawPayload);
    expect(parsed.map((m) => m['name'])).toEqual(['m.proto_signal', 'm.valid_exp']);
    const histSignal = parsed[0]!['histogram'] as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(histSignal, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(histSignal, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(histSignal, 'prototype')).toBe(false);
    expect((histSignal as { polluted?: unknown }).polluted).toBeUndefined();
    expect(histSignal['aggregationTemporality']).toBe(2);

    // 2. Odd-byte PCM pipe chunks preserve exact 16-bit sample alignment across chunk boundaries.
    const expectedSamples = new Float32Array([1000, -2000, 12345, -32768]);
    const rawPcm = floatSamplesToPcm16(expectedSamples);
    let emitStdout: ((chunk: Uint8Array) => void) | undefined;
    let emitClose: ((code: number | null, signal: string | null) => void) | undefined;
    const fakeChild: CaptureChildProcess = {
      stdout: {
        on(_event, listener) {
          emitStdout = listener;
        },
      },
      stderr: { on() {} },
      on(event, listener) {
        if (event === 'close') emitClose = listener as (code: number | null, signal: string | null) => void;
      },
      kill() {
        emitClose?.(0, 'SIGTERM');
      },
    };
    const frames: Float32Array[] = [];
    const opener = createRecorderCaptureOpener({
      spawn: () => fakeChild,
      isInstalled: (cmd) => cmd === 'arecord',
      platform: 'linux',
    });
    const stream = await opener(
      { backend: 'arecord', device: '', frameSamples: 4, noiseSuppression: 'none' },
      { onFrame: (frame) => frames.push(frame), onStopped: () => {} },
    );
    // Split 8 bytes into odd-length chunks: [1, 3, 1, 3] bytes!
    emitStdout!(rawPcm.subarray(0, 1));
    emitStdout!(rawPcm.subarray(1, 4));
    emitStdout!(rawPcm.subarray(4, 5));
    emitStdout!(rawPcm.subarray(5, 8));
    await stream.stop();
    expect(frames).toHaveLength(1);
    expect(Array.from(frames[0]!)).toEqual(Array.from(expectedSamples));

    // 3. voiceStreamFetch + ElevenLabs synthesizeStream detach caller AbortSignal listeners on completion, cancel, and HTTP error.
    const originalFetch = globalThis.fetch;
    const savedKey = process.env['ELEVENLABS_API_KEY'];
    process.env['ELEVENLABS_API_KEY'] = 'test-elevenlabs-placeholder';
    let addedListeners = 0;
    let removedListeners = 0;
    const callerAbort = new AbortController();
    const trackedSignal = callerAbort.signal;
    const origAdd = trackedSignal.addEventListener.bind(trackedSignal);
    const origRemove = trackedSignal.removeEventListener.bind(trackedSignal);
    trackedSignal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'abort') addedListeners += 1;
      if (listener) origAdd(type, listener, opts);
    }) as typeof trackedSignal.addEventListener;
    trackedSignal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) => {
      if (type === 'abort') removedListeners += 1;
      if (listener) origRemove(type, listener, opts);
    }) as typeof trackedSignal.removeEventListener;
    try {
      // 3a. Direct voiceStreamFetch release() detaches listener.
      globalThis.fetch = (async () => new Response('ok', { status: 200 })) as unknown as typeof fetch;
      const direct = await voiceStreamFetch('https://api.elevenlabs.io/test', { method: 'POST' }, trackedSignal);
      expect(addedListeners).toBe(1);
      expect(removedListeners).toBe(0);
      direct.release();
      expect(removedListeners).toBe(1);

      // 3b. ElevenLabs synthesizeStream full consumption detaches listener in finally.
      globalThis.fetch = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })) as unknown as typeof fetch;
      const eleven = createElevenLabsProvider();
      const ttsStream = await eleven.synthesizeStream!({ text: 'hello', signal: trackedSignal });
      const received: Uint8Array[] = [];
      for await (const chunk of ttsStream.chunks) received.push(chunk.data);
      expect(received).toHaveLength(1);
      expect(removedListeners).toBe(addedListeners);

      // 3c. ElevenLabs synthesizeStream HTTP error also detaches listener.
      globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch;
      await expect(eleven.synthesizeStream!({ text: 'hello', signal: trackedSignal })).rejects.toThrow(/401/);
      expect(removedListeners).toBe(addedListeners);

      // 4. resolveAudioInput enforces MAX_VOICE_AUDIO_BYTES (25 MiB) via Content-Length and streaming reader cancellation.
      let declaredCancelled = false;
      globalThis.fetch = (async () => new Response(
        new ReadableStream<Uint8Array>({
          pull() {},
          cancel() { declaredCancelled = true; },
        }),
        { status: 200, headers: { 'content-length': String(MAX_VOICE_AUDIO_BYTES + 1), 'content-type': 'audio/mpeg' } },
      )) as unknown as typeof fetch;
      await expect(resolveAudioInput({
        uri: 'https://93.184.216.34/huge-header.mp3',
        mimeType: 'audio/mpeg',
        format: 'mp3',
        metadata: {},
      })).rejects.toThrow(/maximum allowed size/i);
      expect(declaredCancelled).toBe(true);

      let streamCancelled = false;
      let pulled = 0;
      const chunkBytes = 5 * 1024 * 1024;
      globalThis.fetch = (async () => new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulled += 1;
            controller.enqueue(new Uint8Array(chunkBytes));
          },
          cancel() { streamCancelled = true; },
        }),
        { status: 200, headers: { 'content-type': 'audio/mpeg' } },
      )) as unknown as typeof fetch;
      await expect(resolveAudioInput({
        uri: 'https://93.184.216.34/huge-stream.mp3',
        mimeType: 'audio/mpeg',
        format: 'mp3',
        metadata: {},
      })).rejects.toThrow(/maximum allowed size/i);
      expect(streamCancelled).toBe(true);
      expect(pulled).toBeLessThanOrEqual(7);

      // Control: small audio.uri succeeds cleanly.
      globalThis.fetch = (async () => new Response(new Uint8Array([9, 8, 7]), {
        status: 200,
        headers: { 'content-type': 'audio/wav' },
      })) as unknown as typeof fetch;
      const small = await resolveAudioInput({
        uri: 'https://93.184.216.34/ok.wav',
        mimeType: 'audio/mpeg',
        format: 'wav',
        metadata: {},
      });
      expect(Array.from(small.buffer)).toEqual([9, 8, 7]);
      expect(small.mimeType).toBe('audio/wav');
    } finally {
      globalThis.fetch = originalFetch;
      if (savedKey === undefined) delete process.env['ELEVENLABS_API_KEY'];
      else process.env['ELEVENLABS_API_KEY'] = savedKey;
    }
  });

  test('R5 Track B: createTelemetryEventStream stop() tears down timer/subscriber/gauge, voice providers cap synthesis audio & Vydra model path, and IMAP/SMTP reject command/CRLF injection', async () => {
    // 1. createTelemetryEventStream stop() via abort AND access revocation MUST execute teardown (unsub, abort listener removal, sseSubscribers gauge = 0).
    let activeSubscribers = 0;
    let unsubCalls = 0;
    let revoked = false;
    let emitRecord: ((record: never) => void) | undefined;
    const abortCtrl = new AbortController();
    let abortRemovals = 0;
    const origRemoveAbort = abortCtrl.signal.removeEventListener.bind(abortCtrl.signal);
    abortCtrl.signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) => {
      if (type === 'abort') abortRemovals += 1;
      if (listener) origRemoveAbort(type, listener, opts);
    }) as typeof abortCtrl.signal.removeEventListener;

    const sseRes = createTelemetryEventStream({
      request: new Request('http://127.0.0.1:3421/api/v1/telemetry/stream', { signal: abortCtrl.signal }),
      filter: {},
      view: 'safe',
      rawAccessible: false,
      assertViewAvailable: () => { if (revoked) throw new Error('access revoked'); },
      records: [],
      matchesRecord: () => true,
      subscribe: (listener) => {
        activeSubscribers += 1;
        emitRecord = listener as (record: never) => void;
        return () => {
          unsubCalls += 1;
          activeSubscribers = Math.max(0, activeSubscribers - 1);
        };
      },
      getCapabilities: () => ({
        signals: { events: true, errors: true, metrics: true, traces: false },
        encodings: { json: true, sse: true, otlpJson: { traces: true, metrics: true, logs: true } },
      }),
      getSubscriberCount: () => activeSubscribers,
    });
    expect(activeSubscribers).toBe(1);
    expect(sseSubscribers.total({ stream_type: 'telemetry' })).toBe(1);

    // Abort triggers stop() -> teardown MUST run (unsub called, gauge back to 0, abort listener detached).
    abortCtrl.abort();
    expect(unsubCalls).toBe(1);
    expect(activeSubscribers).toBe(0);
    expect(sseSubscribers.total({ stream_type: 'telemetry' })).toBe(0);
    expect(abortRemovals).toBeGreaterThanOrEqual(1);
    const reader1 = sseRes.body!.getReader();
    await reader1.read();
    expect((await reader1.read()).done).toBe(true);

    // Access revocation on incoming event also runs teardown cleanly without throwing.
    const abortCtrl2 = new AbortController();
    unsubCalls = 0;
    const sseRes2 = createTelemetryEventStream({
      request: new Request('http://127.0.0.1:3421/api/v1/telemetry/stream', { signal: abortCtrl2.signal }),
      filter: {},
      view: 'safe',
      rawAccessible: false,
      assertViewAvailable: () => { if (revoked) throw new Error('access revoked'); },
      records: [],
      matchesRecord: () => true,
      subscribe: (listener) => {
        activeSubscribers += 1;
        emitRecord = listener as (record: never) => void;
        return () => {
          unsubCalls += 1;
          activeSubscribers = Math.max(0, activeSubscribers - 1);
        };
      },
      getCapabilities: () => ({
        signals: { events: true, errors: true, metrics: true, traces: false },
        encodings: { json: true, sse: true, otlpJson: { traces: true, metrics: true, logs: true } },
      }),
      getSubscriberCount: () => activeSubscribers,
    });
    expect(activeSubscribers).toBe(1);
    revoked = true;
    emitRecord!({} as never);
    expect(unsubCalls).toBe(1);
    expect(activeSubscribers).toBe(0);
    expect(sseSubscribers.total({ stream_type: 'telemetry' })).toBe(0);
    await sseRes2.body?.cancel().catch(() => undefined);

    // 2. Voice providers (Vydra, ElevenLabs, OpenAI) cap synthesis response bytes via streaming cancellation, and Vydra refuses traversal in modelId.
    const originalFetch = globalThis.fetch;
    const savedVydra = process.env['VYDRA_API_KEY'];
    const savedEleven = process.env['ELEVENLABS_API_KEY'];
    const savedOpenAi = process.env['OPENAI_API_KEY'];
    process.env['VYDRA_API_KEY'] = 'test-vydra-key';
    process.env['ELEVENLABS_API_KEY'] = 'test-eleven-key';
    process.env['OPENAI_API_KEY'] = 'test-openai-key';
    try {
      const vydra = createVydraProvider();
      await expect(vydra.synthesize!({ text: 'hi', modelId: '../admin' })).rejects.toThrow(/Invalid Vydra model id/i);
      await expect(vydra.synthesize!({ text: 'hi', modelId: 'elevenlabs/../secret' })).rejects.toThrow(/Invalid Vydra model id/i);

      const makeHugeAudioStream = (onCancel: () => void) => new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(6 * 1024 * 1024));
        },
        cancel() { onCancel(); },
      });

      let vydraCancelled = false;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/models/elevenlabs/tts')) {
          return Response.json({ audio_url: 'https://93.184.216.34/out.mp3' });
        }
        return new Response(makeHugeAudioStream(() => { vydraCancelled = true; }), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }) as unknown as typeof fetch;
      await expect(vydra.synthesize!({ text: 'hi', modelId: 'elevenlabs/tts' })).rejects.toThrow(/maximum allowed size/i);
      expect(vydraCancelled).toBe(true);

      let elevenCancelled = false;
      globalThis.fetch = (async () => new Response(makeHugeAudioStream(() => { elevenCancelled = true; }), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      })) as unknown as typeof fetch;
      await expect(createElevenLabsProvider().synthesize!({ text: 'hi' })).rejects.toThrow(/maximum allowed size/i);
      expect(elevenCancelled).toBe(true);

      let openaiCancelled = false;
      globalThis.fetch = (async () => new Response(makeHugeAudioStream(() => { openaiCancelled = true; }), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      })) as unknown as typeof fetch;
      await expect(createOpenAIProvider().synthesize!({ text: 'hi' })).rejects.toThrow(/maximum allowed size/i);
      expect(openaiCancelled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
      if (savedVydra === undefined) delete process.env['VYDRA_API_KEY']; else process.env['VYDRA_API_KEY'] = savedVydra;
      if (savedEleven === undefined) delete process.env['ELEVENLABS_API_KEY']; else process.env['ELEVENLABS_API_KEY'] = savedEleven;
      if (savedOpenAi === undefined) delete process.env['OPENAI_API_KEY']; else process.env['OPENAI_API_KEY'] = savedOpenAi;
    }

    // 3. IMAP findSelectedDraftByMessageId rejects CRLF/NUL/control chars and escapes quotes/backslashes via imapQuoteCredential.
    const sentImapCommands: string[] = [];
    const fakeImapSession = {
      command: async (cmd: string) => {
        sentImapCommands.push(cmd);
        return ['* SEARCH 42'];
      },
    } as unknown as ImapSession;
    await expect(findSelectedDraftByMessageId(fakeImapSession, '<id@x>\r\nA999 LOGOUT')).rejects.toThrow(/Invalid IMAP Message-ID/i);
    await expect(findSelectedDraftByMessageId(fakeImapSession, '<id\x00@x>')).rejects.toThrow(/Invalid IMAP Message-ID/i);
    expect(sentImapCommands).toHaveLength(0);
    const uid = await findSelectedDraftByMessageId(fakeImapSession, '<abc"def\\1@example.test>');
    expect(uid).toBe(42);
    expect(sentImapCommands[0]).toBe('UID SEARCH HEADER Message-ID "<abc\\"def\\\\1@example.test>"');

    // 4. SMTP greetAndEhlo rejects CRLF, NUL, and whitespace in hostname before sending EHLO.
    const writtenSmtp: string[] = [];
    const makeFakeSocket = () => {
      const sock = Object.assign(new EventEmitter(), {
        setEncoding() {},
        write(data: string) { writtenSmtp.push(data); return true; },
        destroy() {},
      });
      return sock;
    };
    for (const badHost of ['evil.test\r\nMAIL FROM:<x>', 'evil.test\x00', 'evil host', '']) {
      const client = new SmtpClient({
        socket: makeFakeSocket() as never,
        hostname: badHost,
        username: 'u',
        password: 'p',
      });
      await expect(client.verifyAuth()).rejects.toThrow(/Invalid SMTP EHLO hostname/i);
    }
    expect(writtenSmtp).toHaveLength(0);
  });

  test('R6 Track B: Vydra audio_url SSRF/redirect refusal, Anthropic batch redirect x-api-key stripping & bounded read, voiceHttpError 64 KiB cap, path-segment traversal refusals, and IMAP finishInterruptedMove safe Message-ID quoting', async () => {
    const originalFetch = globalThis.fetch;
    const savedVydra = process.env['VYDRA_API_KEY'];
    const savedEleven = process.env['ELEVENLABS_API_KEY'];
    process.env['VYDRA_API_KEY'] = 'test-vydra-key';
    process.env['ELEVENLABS_API_KEY'] = 'test-eleven-key';
    try {
      // 1. Vydra audio_url SSRF and redirect refusals via checkDestination + egress.
      const vydra = createVydraProvider();
      for (const badAudioUrl of [
        'http://169.254.169.254/latest/meta-data/',
        'https://127.0.0.1/internal.mp3',
        'https://10.0.0.5/private.mp3',
        'http://93.184.216.34/plaintext.mp3',
      ]) {
        const seenAudioFetches: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url.includes('/models/elevenlabs/tts')) {
            return Response.json({ audio_url: badAudioUrl });
          }
          seenAudioFetches.push(url);
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }) as unknown as typeof fetch;
        await expect(vydra.synthesize!({ text: 'hi', modelId: 'elevenlabs/tts' })).rejects.toThrow(/Vydra audio URL was not fetched/i);
        expect(seenAudioFetches).toHaveLength(0);
      }

      // 302 redirect from a public audio_url is refused without following.
      const redirectTargets: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/models/elevenlabs/tts')) {
          return Response.json({ audio_url: 'https://93.184.216.34/start.mp3' });
        }
        redirectTargets.push(url);
        return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/steal' } });
      }) as unknown as typeof fetch;
      await expect(vydra.synthesize!({ text: 'hi', modelId: 'elevenlabs/tts' })).rejects.toThrow(/redirect/i);
      expect(redirectTargets).toEqual(['https://93.184.216.34/start.mp3']);

      // 2. voiceHttpError reads at most 64 KiB and cancels an unbounded error stream.
      let errStreamCancelled = false;
      let errChunksPulled = 0;
      const hugeErrRes = new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          errChunksPulled += 1;
          controller.enqueue(new Uint8Array(32 * 1024).fill(0x45));
        },
        cancel() { errStreamCancelled = true; },
      }), { status: 500 });
      const err = await voiceHttpError('Vydra', 'synthesis', hugeErrRes);
      expect(err.status).toBe(500);
      expect(errStreamCancelled).toBe(true);
      expect(errChunksPulled).toBeLessThanOrEqual(3);

      // 3. Anthropic batch getResults: manual redirect strips x-api-key cross-origin, refuses HTTP downgrade, and caps oversized results.
      const anthropic = new AnthropicProvider('anthropic-test-placeholder');
      const capturedCalls: Array<{ url: string; apiKey: string | null; redirect: string | undefined }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        capturedCalls.push({ url, apiKey: headers.get('x-api-key'), redirect: init?.redirect });
        if (url === 'https://api.anthropic.com/v1/messages/batches/batch_ok') {
          return Response.json({
            id: 'batch_ok',
            processing_status: 'ended',
            results_url: 'https://api.anthropic.com/v1/messages/batches/batch_ok/results',
          });
        }
        if (url === 'https://api.anthropic.com/v1/messages/batches/batch_ok/results') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://93.184.216.34/signed-batches/batch_ok.jsonl?sig=abc' },
          });
        }
        if (url.startsWith('https://93.184.216.34/')) {
          const line = JSON.stringify({
            custom_id: 'req-1',
            result: {
              type: 'succeeded',
              message: {
                content: [{ type: 'text', text: 'batch-done' }],
                stop_reason: 'end_turn',
                usage: { input_tokens: 5, output_tokens: 2 },
              },
            },
          });
          return new Response(`${line}\n`, { status: 200, headers: { 'content-type': 'application/jsonl' } });
        }
        throw new Error(`Unexpected URL ${url}`);
      }) as unknown as typeof fetch;

      const batchResults = await anthropic.batch!.getResults('batch_ok');
      expect(batchResults).toHaveLength(1);
      expect(batchResults[0]?.status).toBe('succeeded');
      expect(capturedCalls[1]).toEqual({
        url: 'https://api.anthropic.com/v1/messages/batches/batch_ok/results',
        apiKey: 'anthropic-test-placeholder',
        redirect: 'manual',
      });
      expect(capturedCalls[2]).toEqual({
        url: 'https://93.184.216.34/signed-batches/batch_ok.jsonl?sig=abc',
        apiKey: null,
        redirect: 'manual',
      });

      // HTTP downgrade redirect on results_url is refused.
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/batches/batch_http')) {
          return Response.json({
            id: 'batch_http',
            processing_status: 'ended',
            results_url: 'https://api.anthropic.com/v1/messages/batches/batch_http/results',
          });
        }
        return new Response(null, { status: 302, headers: { location: 'http://api.anthropic.com/plain' } });
      }) as unknown as typeof fetch;
      await expect(anthropic.batch!.getResults('batch_http')).rejects.toThrow(/non-HTTPS redirect/i);

      // Oversized batch results response (> 64 MiB Content-Length) is rejected without reading unbounded text.
      let batchStreamCancelled = false;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/batches/batch_huge')) {
          return Response.json({
            id: 'batch_huge',
            processing_status: 'ended',
            results_url: 'https://api.anthropic.com/v1/messages/batches/batch_huge/results',
          });
        }
        return new Response(new ReadableStream<Uint8Array>({
          cancel() { batchStreamCancelled = true; },
        }), { status: 200, headers: { 'content-length': String(100 * 1024 * 1024) } });
      }) as unknown as typeof fetch;
      await expect(anthropic.batch!.getResults('batch_huge')).rejects.toThrow(/exceeded the .* limit/i);
      expect(batchStreamCancelled).toBe(true);

      // 4. Path-segment traversal refusals across Anthropic batch, Cloudflare gateway, ElevenLabs, artifact path, memory-spine, and session-spine.
      await expect(anthropic.batch!.retrieveBatch('..')).rejects.toThrow(/Invalid Anthropic batch id/i);
      await expect(anthropic.batch!.cancelBatch!('.')).rejects.toThrow(/Invalid Anthropic batch id/i);
      expect(() => resolveCloudflareGatewayBaseUrl({
        get: (key) => (key === 'cloudflare.accountId' ? '..' : 'gw-1'),
      })).toThrow(/Invalid Cloudflare account id/i);
      await expect(createElevenLabsProvider().synthesize!({ text: 'hi', voiceId: 'bad\x00voice' })).rejects.toThrow(/Invalid ElevenLabs voice id/i);
      expect(() => buildArtifactContentPath('..')).toThrow(/Invalid artifact id/i);
      const memTransport = createMemorySpineRestTransport({
        baseUrl: 'http://127.0.0.1:3421',
        authToken: 'tok',
        fetchImpl: (async () => { throw new Error('must not fetch'); }) as unknown as typeof fetch,
      });
      await expect(memTransport.get('..')).rejects.toThrow(/Invalid memory record id/i);
      await expect(postSessionSpineClose(
        { baseUrl: 'http://127.0.0.1:3421', token: 'tok' },
        '..',
      )).rejects.toThrow(/Invalid session id/i);

      // 5. IMAP finishInterruptedMove refuses unquotable non-ASCII Message-ID without emitting malformed UID SEARCH wire bytes, and safely quotes valid ASCII Message-IDs.
      const imapCommands: string[] = [];
      const makeInterruptedSession = (messageIdHeader: string) => ({
        command: async (cmd: string) => {
          imapCommands.push(cmd);
          if (cmd.startsWith('SELECT ')) return ['* OK [UIDVALIDITY 77]'];
          if (cmd === 'UID SEARCH UID 5') return ['* SEARCH 5'];
          if (cmd === 'UID FETCH 5 FLAGS') return ['* 1 FETCH (UID 5 FLAGS (\\Deleted))'];
          if (cmd.startsWith('UID SEARCH HEADER Message-ID ')) return ['* SEARCH 99'];
          return [];
        },
        commandFrames: async (cmd: string) => {
          imapCommands.push(cmd);
          if (cmd === 'LIST "" "*"') return [{ syntax: '* LIST (\\Trash) "/" "Trash"' }];
          if (cmd.includes('HEADER.FIELDS (MESSAGE-ID)')) {
            return [
              { syntax: '* 1 FETCH (UID 5 BODY[HEADER.FIELDS (MESSAGE-ID)] ', literal: messageIdHeader },
              { syntax: ')' },
            ];
          }
          return [];
        },
      }) as unknown as ImapSession;
      await expect(
        applyImapMessageAction(makeInterruptedSession('Message-ID: <bad\u00e9@example.test>\r\n'), 'INBOX', 5, 77, 'delete', ['UIDPLUS']),
      ).rejects.toThrow(/no copy of it is in 'Trash'/i);
      expect(imapCommands.some((cmd) => cmd.startsWith('UID SEARCH HEADER Message-ID'))).toBe(false);

      imapCommands.length = 0;
      const moved = await applyImapMessageAction(
        makeInterruptedSession('Message-ID: <ok-123@example.test>\r\n'),
        'INBOX',
        5,
        77,
        'delete',
        ['UIDPLUS'],
      );
      expect(moved).toEqual({ uid: 5, action: 'delete', movedTo: 'Trash' });
      expect(imapCommands).toContain('UID SEARCH HEADER Message-ID "<ok-123@example.test>"');
    } finally {
      globalThis.fetch = originalFetch;
      if (savedVydra === undefined) delete process.env['VYDRA_API_KEY']; else process.env['VYDRA_API_KEY'] = savedVydra;
      if (savedEleven === undefined) delete process.env['ELEVENLABS_API_KEY']; else process.env['ELEVENLABS_API_KEY'] = savedEleven;
    }
  });

  test('R7 Track B: Google upload URL & path-segment guards, Gemini key header, Anthropic redirect SSRF check, OpenAI batch 64 MiB cap, Microsoft voiceFetch timeout, and payments currency regex escaping', async () => {
    const originalFetch = globalThis.fetch;
    const savedGeminiKey = process.env['GEMINI_API_KEY'];
    const savedGeminiBase = process.env['GEMINI_API_BASE_URL'];
    process.env['GEMINI_API_KEY'] = 'test-gemini-placeholder-key';
    delete process.env['GEMINI_API_BASE_URL'];

    try {
      // 1. Voice Google provider: refuses cross-origin / HTTP-downgrade x-goog-upload-url and 3xx finalize redirects without sending x-goog-api-key; refuses traversal model & file cleanup path.
      const googleVoice = createGoogleProvider();
      const baseAudio = { mimeType: 'audio/wav', format: 'wav' as const, dataBase64: Buffer.from('RIFFtest').toString('base64'), metadata: {} };

      for (const badUploadUrl of [
        'https://evil.example/upload/steal',
        'http://generativelanguage.googleapis.com/upload/downgrade',
        'https://user:pass@generativelanguage.googleapis.com/upload/cred',
      ]) {
        const seenUrls: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          seenUrls.push(url);
          if (url.endsWith('/upload/v1beta/files')) {
            return new Response('', { status: 200, headers: { 'x-goog-upload-url': badUploadUrl } });
          }
          throw new Error(`Must not fetch untrusted upload URL: ${url}`);
        }) as unknown as typeof fetch;
        await expect(googleVoice.transcribe!({
          audio: baseAudio,
          metadata: { preferFilesApi: true },
        })).rejects.toThrow(/origin or protocol/i);
        expect(seenUrls).toEqual(['https://generativelanguage.googleapis.com/upload/v1beta/files']);
      }

      // 3xx redirect on finalize is refused (redirect: 'manual').
      let sawFinalizeRedirectManual = false;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/upload/v1beta/files')) {
          return new Response('', {
            status: 200,
            headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=ok1' },
          });
        }
        sawFinalizeRedirectManual = init?.redirect === 'manual';
        return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
      }) as unknown as typeof fetch;
      await expect(googleVoice.transcribe!({
        audio: baseAudio,
        metadata: { preferFilesApi: true },
      })).rejects.toThrow(/refused redirect/i);
      expect(sawFinalizeRedirectManual).toBe(true);

      // Same-origin HTTPS upload succeeds; traversal file.name in cleanup DELETE is safely skipped; traversal modelId is refused.
      const deleteUrls: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (init?.method === 'DELETE') {
          deleteUrls.push(url);
          return new Response('', { status: 200 });
        }
        if (url.endsWith('/upload/v1beta/files')) {
          return new Response('', {
            status: 200,
            headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=ok2' },
          });
        }
        if (url.includes('upload_id=ok2')) {
          return Response.json({
            file: { name: 'files/../../secret', uri: 'https://generativelanguage.googleapis.com/v1beta/files/1', mimeType: 'audio/wav' },
          });
        }
        return Response.json({ candidates: [{ content: { parts: [{ text: 'hello world' }] } }] });
      }) as unknown as typeof fetch;
      const okTranscript = await googleVoice.transcribe!({
        audio: baseAudio,
        metadata: { preferFilesApi: true },
      });
      expect(okTranscript.text).toBe('hello world');
      expect(deleteUrls).toHaveLength(0);

      await expect(googleVoice.transcribe!({ audio: baseAudio, modelId: '..' })).rejects.toThrow(/Invalid Google transcription model/i);

      // 2. GeminiProvider path-segment guards (chat model, embed model, deleteCachedContent name) & fetchGeminiModelIds API key header.
      const geminiSeen: Array<{ url: string; apiKey: string | null }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        geminiSeen.push({ url, apiKey: new Headers(init?.headers).get('x-goog-api-key') });
        if (url.endsWith('/models?pageSize=1000')) {
          return Response.json({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] });
        }
        if (url.endsWith('/cachedContents')) {
          return Response.json({ name: 'cachedContents/../../pwn', expireTime: new Date(Date.now() + 60_000).toISOString() });
        }
        return new Response('data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }) as unknown as typeof fetch;

      const geminiModels = await fetchGeminiModelIds('test-gemini-discovery-placeholder');
      expect(geminiModels).toEqual(['gemini-2.5-flash']);
      expect(geminiSeen[0]).toEqual({
        url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
        apiKey: 'test-gemini-discovery-placeholder',
      });
      expect(geminiSeen[0]!.url).not.toContain('key=');

      const gemini = new GeminiProvider('test-gemini-placeholder-key', undefined, undefined, { maxRetries: 0 });
      await expect(gemini.chat({ model: '..', messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/Invalid Gemini model/i);
      await expect(gemini.embed({ text: 'hi', model: '..', dimensions: 256, usage: 'query' })).rejects.toThrow(/Invalid Gemini embedding model/i);

      // Verify deleteCachedContent refuses traversal cache names without sending DELETE.
      const largeSystem = 'S'.repeat(16_000);
      await gemini.chat({ model: 'gemini-2.5-flash', systemPrompt: largeSystem, messages: [{ role: 'user', content: '1' }] });
      await gemini.chat({ model: 'gemini-2.5-flash', systemPrompt: largeSystem, messages: [{ role: 'user', content: '2' }] });
      const callsBeforeDispose = geminiSeen.length;
      await gemini.dispose();
      expect(geminiSeen.length).toBe(callsBeforeDispose);

      // 3. Anthropic Vertex path-segment guards for projectId, region, and model.
      const fakeAuthClient = {
        projectId: 'proj-ok',
        getRequestHeaders: async () => new Headers({ Authorization: 'Bearer test-vertex-tok' }),
      };
      const badProjectClient = await createAnthropicVertexClient({
        projectId: '..',
        region: 'us-central1',
        authClient: fakeAuthClient as never,
      });
      await expect(
        (badProjectClient as unknown as { buildRequest(opts: Record<string, unknown>): Promise<unknown> }).buildRequest({
          path: '/v1/messages',
          method: 'post',
          body: { model: 'claude-sonnet-4-5', messages: [] },
        }),
      ).rejects.toThrow(/Invalid Vertex projectId/i);

      const badRegionClient = await createAnthropicVertexClient({
        projectId: 'proj-ok',
        region: '..',
        authClient: fakeAuthClient as never,
      });
      await expect(
        (badRegionClient as unknown as { buildRequest(opts: Record<string, unknown>): Promise<unknown> }).buildRequest({
          path: '/v1/messages/count_tokens',
          method: 'post',
          body: { messages: [] },
        }),
      ).rejects.toThrow(/Invalid Vertex region/i);

      const okVertexClient = await createAnthropicVertexClient({
        projectId: 'proj-ok',
        region: 'us-central1',
        authClient: fakeAuthClient as never,
      });
      await expect(
        (okVertexClient as unknown as { buildRequest(opts: Record<string, unknown>): Promise<unknown> }).buildRequest({
          path: '/v1/messages',
          method: 'post',
          body: { model: '..', messages: [] },
        }),
      ).rejects.toThrow(/Invalid Vertex model/i);

      // 4. Anthropic batch results_url refuses off-origin HTTPS redirects to metadata/loopback/private IPs via checkDestination.
      const anthropic = new AnthropicProvider('anthropic-test-placeholder');
      for (const ssrfTarget of [
        'https://169.254.169.254/latest/meta-data/',
        'https://127.0.0.1/internal',
        'https://10.0.0.5/private',
        'https://[::1]/loopback',
      ]) {
        const fetchedUrls: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          fetchedUrls.push(url);
          if (url.endsWith('/batches/batch_ssrf')) {
            return Response.json({
              id: 'batch_ssrf',
              processing_status: 'ended',
              results_url: 'https://api.anthropic.com/v1/messages/batches/batch_ssrf/results',
            });
          }
          return new Response(null, { status: 302, headers: { location: ssrfTarget } });
        }) as unknown as typeof fetch;
        await expect(anthropic.batch!.getResults('batch_ssrf'), ssrfTarget).rejects.toThrow(/refused redirect destination/i);
        expect(fetchedUrls, ssrfTarget).toEqual([
          'https://api.anthropic.com/v1/messages/batches/batch_ssrf',
          'https://api.anthropic.com/v1/messages/batches/batch_ssrf/results',
        ]);
      }

      // 5. OpenAI batch result download enforces the 64 MiB streaming cap and cancels oversized streams.
      let openaiStreamCancelled = false;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/batches/batch_oai_huge')) {
          return Response.json({ id: 'batch_oai_huge', status: 'completed', output_file_id: 'file_huge', error_file_id: null });
        }
        if (url.endsWith('/files/file_huge/content')) {
          return new Response(new ReadableStream<Uint8Array>({
            cancel() { openaiStreamCancelled = true; },
          }), { status: 200, headers: { 'content-length': String(100 * 1024 * 1024) } });
        }
        throw new Error(`Unexpected OpenAI URL: ${url}`);
      }) as unknown as typeof fetch;
      const openai = new OpenAIProvider('openai-test-placeholder');
      await expect(openai.batch!.getResults('batch_oai_huge')).rejects.toThrow(/exceeded the .* limit/i);
      expect(openaiStreamCancelled).toBe(true);

      // 6. Microsoft voice provider listVoices routes through voiceFetch (attaching a timeout AbortSignal).
      let msVoiceSignal: AbortSignal | null | undefined;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        msVoiceSignal = init?.signal;
        return Response.json([{ ShortName: 'en-US-AriaNeural', FriendlyName: 'Aria', Locale: 'en-US', Gender: 'Female' }]);
      }) as unknown as typeof fetch;
      const msVoices = await createMicrosoftProvider().listVoices!();
      expect(msVoices).toHaveLength(1);
      expect(msVoiceSignal).toBeInstanceOf(AbortSignal);

      // 7. Payments currency regex escaping prevents SyntaxError and wildcard stripping on malformed currency codes.
      expect(() => parseMinorUnits('USD 12.50', 'USD(')).not.toThrow();
      expect(parseMinorUnits('12.50', '.*')).toBe(1250);
      expect(() => readOwnerAmount('25.00', 'USD(' as never)).not.toThrow();
      expect(readOwnerAmount('25.00', '.*' as never)).toBe(2500);
      expect(() => readRepricedCheckoutInCode({
        previous: {
          currency: 'USD(',
          total: { amountMinorUnits: 1000, currency: 'USD(' },
          lines: [{ label: 'Widget', quantity: 1, amountMinorUnits: 1000 }],
          deliveryOptions: [],
        } as never,
        reading: {
          currency: 'USD(',
          total: '$10.00',
          lines: [{ label: 'Widget', amount: '$10.00', quantity: 1 }],
        } as never,
        current: { checkout: { text: 'Widget $12.00\nTotal $12.00' } },
      })).not.toThrow();
    } finally {
      globalThis.fetch = originalFetch;
      if (savedGeminiKey === undefined) delete process.env['GEMINI_API_KEY']; else process.env['GEMINI_API_KEY'] = savedGeminiKey;
      if (savedGeminiBase === undefined) delete process.env['GEMINI_API_BASE_URL']; else process.env['GEMINI_API_BASE_URL'] = savedGeminiBase;
    }
  });

  test('R8 Track B: ElevenLabs transcribe validates source_url via checkDestination and discovery scanner treats IPv6/127.0.0.2 loopback as local', async () => {
    const originalFetch = globalThis.fetch;
    const savedKey = process.env['ELEVENLABS_API_KEY'];
    process.env['ELEVENLABS_API_KEY'] = 'elevenlabs-r8-placeholder';
    try {
      // 1. ElevenLabs source_url must reject non-HTTPS, userinfo, loopback, private, and metadata URLs before calling ElevenLabs.
      let providerCalls = 0;
      const capturedSourceUrls: string[] = [];
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        providerCalls += 1;
        if (init?.body instanceof FormData) {
          const val = init.body.get('source_url');
          if (typeof val === 'string') capturedSourceUrls.push(val);
        }
        return Response.json({ text: 'transcribed ok', language_code: 'en' });
      }) as unknown as typeof fetch;

      const elevenlabs = createElevenLabsProvider();
      for (const blockedUri of [
        'http://93.184.216.34/audio.mp3',
        'https://user:pass@93.184.216.34/audio.mp3',
        'https://127.0.0.1/internal.mp3',
        'https://[::1]/internal.mp3',
        'https://10.0.0.5/private.mp3',
        'https://169.254.169.254/latest/meta-data/',
      ]) {
        await expect(
          elevenlabs.transcribe!({ audio: { uri: blockedUri, mimeType: 'audio/mpeg', format: 'mp3', metadata: {} } }),
          blockedUri,
        ).rejects.toThrow(/Voice audio uri was not fetched/i);
      }
      expect(providerCalls).toBe(0);

      // Control: valid public HTTPS IP literal passes checkDestination and submits canonical checked.url.href.
      const okTranscript = await elevenlabs.transcribe!({
        audio: { uri: 'https://93.184.216.34:443/audio.mp3', mimeType: 'audio/mpeg', format: 'mp3', metadata: {} },
      });
      expect(providerCalls).toBe(1);
      expect(capturedSourceUrls).toEqual(['https://93.184.216.34/audio.mp3']);
      expect(okTranscript.text).toBe('transcribed ok');

      // 2. Discovery scanner uses isLoopbackHost so [::1] and 127.0.0.2 get the local display name without host suffix.
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes(':11434/v1/models')) {
          return Response.json({ data: [{ id: 'llama3:latest' }] });
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch;

      const scanned = await scanHosts(['[::1]', '127.0.0.2', '192.168.1.50']);
      const namesByHost = new Map(scanned.servers.map((server) => [server.host, server.name]));
      expect(namesByHost.get('[::1]')).toBe('Ollama');
      expect(namesByHost.get('127.0.0.2')).toBe('Ollama');
      expect(namesByHost.get('192.168.1.50')).toBe('Ollama (192.168.1.50)');
    } finally {
      globalThis.fetch = originalFetch;
      if (savedKey === undefined) delete process.env['ELEVENLABS_API_KEY']; else process.env['ELEVENLABS_API_KEY'] = savedKey;
    }
  });
});
