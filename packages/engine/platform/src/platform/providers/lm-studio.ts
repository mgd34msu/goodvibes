import { ProviderAttemptDeniedError, revalidateProviderAttempt } from './attempt-guard.js';
import type { ProviderCapability } from './capabilities.js';
import type {
  ChatRequest,
  ChatResponse,
  LLMProvider,
  PartialToolCall,
  ProviderEmbeddingRequest,
  ProviderEmbeddingResult,
  ProviderMessage,
  ProviderRuntimeMetadata,
  ProviderRuntimeMetadataDeps,
} from './interface.js';
import type { ToolCall, ToolDefinition } from '../types/tools.js';
import { OpenAICompatProvider, type OpenAICompatOptions } from './openai-compat.js';
import { LOCAL_SERVER_EFFORT } from './discovered-traits.js';
import { getCacheCapability, type ProviderCacheCapability } from './cache-capability.js';
import { reasoningEffortLevels } from './reasoning-effort.js';
import { ProviderError } from '../types/errors.js';
import { withRetry } from '../utils/retry.js';
import { trackDeliveredOutput } from './stream-delivery.js';
import { instrumentedLlmCall } from '../runtime/llm-observability.js';
import { instrumentedFetch } from '../utils/fetch-with-timeout.js';
import {
  buildHttpError,
  buildResponsesInput,
  buildResponsesReasoning,
  buildResponsesTools,
  consumeSSE,
  createResponsesClient,
  deriveNativeChatUrl,
  extractNativeMessageText,
  type LMStudioResponsesClient,
  type LMStudioResponsesStream,
  mapNativeReasoningEffort,
  type NativeChatContext,
  type NativeChatResult,
  type NativeFetch,
  normalizeProviderError,
  toNativeChatInput,
  toRecord,
} from './lm-studio-helpers.js';
import { toolCallArgumentFields } from './tool-formats.js';
import { isOtherApiFailure } from './provider-error.js';
import { mapLmStudioStopReason } from './stop-reason-maps.js';

const DELEGATE_TO_COMPAT = Symbol('lm-studio-delegate-to-compat');

export interface LMStudioProviderOptions extends OpenAICompatOptions {
  nativeFetch?: NativeFetch | undefined;
  responsesClient?: LMStudioResponsesClient | undefined;
  compatProvider?: LLMProvider | undefined;
  capabilities?: Partial<ProviderCapability> | undefined;
}

export class LMStudioProvider implements LLMProvider {
  readonly name: string;
  readonly credentialAuthority = 'anonymous' as const;
  readonly models: string[];
  readonly capabilities?: Partial<ProviderCapability> | undefined;
  /** How this server caches prompts; the capability registry reports it as this provider's caching. */
  readonly cacheCapability: ProviderCacheCapability;

  private readonly defaultModel: string;
  private readonly nativeChatUrl: string;
  private readonly nativeFetch: NativeFetch;
  private readonly nativeHeaders: Record<string, string>;
  private readonly responsesClient: LMStudioResponsesClient;
  private readonly compatProvider: LLMProvider;

  constructor(opts: LMStudioProviderOptions) {
    this.nativeHeaders = { ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}), ...opts.defaultHeaders };
    this.name = opts.name;
    this.models = [...(opts.models ?? [])];
    this.capabilities = opts.capabilities;
    this.cacheCapability = opts.cacheCapability ?? getCacheCapability(opts.name);
    this.defaultModel = opts.defaultModel ?? opts.models?.[0] ?? '';
    this.nativeChatUrl = deriveNativeChatUrl(opts.baseURL);
    this.nativeFetch = opts.nativeFetch ?? instrumentedFetch;
    this.responsesClient = opts.responsesClient ?? createResponsesClient(opts.baseURL, opts.apiKey, opts.defaultHeaders);
    this.compatProvider = opts.compatProvider ?? new OpenAICompatProvider(opts);
  }

  isConfigured(): boolean {
    return this.compatProvider.isConfigured?.() ?? true;
  }

  async chat(params: ChatRequest): Promise<ChatResponse> {
    // After any answer text has reached the caller a retry would repeat it, so
    // the error becomes final (the same rule the other providers apply).
    const { onDelta, canRetry } = trackDeliveredOutput(params.onDelta);
    const tracked: ChatRequest = onDelta ? { ...params, onDelta } : params;
    const outcome = (await instrumentedLlmCall(
      () => withRetry(async (): Promise<ChatResponse | typeof DELEGATE_TO_COMPAT> => {
        const model = params.model || this.defaultModel;
        const nativeContext = this.getNativeChatContext(params.messages, params.tools);
        // Once this attempt has shown the caller any text, another API would
        // start the answer over and the stream would repeat it; the failure
        // surfaces instead.
        let emitted = false;
        const attemptParams: ChatRequest = tracked.onDelta
          ? { ...tracked, onDelta: (delta) => { emitted = true; tracked.onDelta?.(delta); } }
          : tracked;

        if (nativeContext) {
          try {
            return await this.chatViaNativeChat(attemptParams, model, nativeContext);
          } catch (err: unknown) {
            if (err instanceof ProviderAttemptDeniedError) throw err;
            if (emitted || !isOtherApiFailure(err)) {
              throw normalizeProviderError(err, this.name, 'chat', 'request');
            }
          }
        }

        try {
          return await this.chatViaResponses(attemptParams, model);
        } catch (err: unknown) {
          if (err instanceof ProviderAttemptDeniedError) throw err;
          if (emitted || !isOtherApiFailure(err)) {
            throw normalizeProviderError(err, this.name, 'chat', 'request');
          }
        }

        return DELEGATE_TO_COMPAT;
      }, { ...(params.signal ? { signal: params.signal } : {}), ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}), ...(params.maxRetries !== undefined ? { maxRetries: params.maxRetries } : {}), canRetry }, params.onRetry),
      {
        provider: this.name,
        model: params.model || this.defaultModel,
        // The compat provider retries and records the call itself.
        isHandover: (result) => result === DELEGATE_TO_COMPAT,
      },
    )).result;
    if (outcome === DELEGATE_TO_COMPAT) return this.compatProvider.chat(params);
    return outcome;
  }

  async embed(request: ProviderEmbeddingRequest): Promise<ProviderEmbeddingResult> {
    if (!this.compatProvider.embed) {
      throw new ProviderError('LM Studio OpenAI-compatible transport does not support embeddings.', {
        statusCode: 501,
        provider: this.name,
        operation: 'embed',
        phase: 'response',
      });
    }
    return this.compatProvider.embed(request);
  }

  async describeRuntime(deps: ProviderRuntimeMetadataDeps): Promise<ProviderRuntimeMetadata> {
    const { buildStandardProviderAuthRoutes } = await import('./runtime-metadata.js');
    const authRoutes = await buildStandardProviderAuthRoutes({
      providerId: this.name,
      apiKeyEnvVars: ['LM_STUDIO_API_KEY'],
      secretKeys: ['LM_STUDIO_API_KEY', 'OPENAI_COMPATIBLE_API_KEY', 'OPENAI_COMPAT_API_KEY'],
      allowAnonymous: true,
      anonymousConfigured: true,
      anonymousDetail: 'LM Studio local servers can be used anonymously unless the host is configured with auth.',
    }, deps);
    return {
      auth: {
        mode: 'anonymous',
        configured: true,
        detail: 'LM Studio is treated as a local-first provider with optional API-key support.',
        envVars: ['LM_STUDIO_API_KEY'],
        routes: authRoutes,
      },
      models: {
        ...(this.defaultModel ? { defaultModel: this.defaultModel } : {}),
        models: this.models,
      },
      usage: {
        streaming: true,
        toolCalling: true,
        parallelTools: true,
        promptCaching: false,
        notes: ['LM Studio native chat SSE carries a single message without tools; every other request, and every request with tools, goes by the responses or OpenAI-compatible path with the whole transcript (native chat takes no client tool definitions).'],
      },
      policy: {
        local: true,
        streamProtocol: 'lmstudio-native-or-responses',
        reasoningMode: 'native-reasoning-events',
        supportedReasoningEfforts: reasoningEffortLevels(LOCAL_SERVER_EFFORT),
        cacheStrategy: 'provider-managed',
      },
    };
  }

  /**
   * The native chat endpoint (`/api/v1/chat`) runs tools only server-side
   * (LM Studio integrations: plugins and MCP servers); it takes no client
   * function definitions and returns no tool calls for the caller to run. So
   * it carries only a single tool-less user message, never a continuation of
   * an earlier turn: every other request goes by the responses or
   * OpenAI-compatible path with the whole transcript.
   */
  private getNativeChatContext(
    messages: ProviderMessage[],
    tools: ToolDefinition[] | undefined,
  ): NativeChatContext | null {
    if ((tools?.length ?? 0) > 0) return null;
    const only = messages.length === 1 ? messages[0] : undefined;
    if (!only || only.role !== 'user') return null;
    return { input: toNativeChatInput(only.content) };
  }

  private async chatViaNativeChat(
    params: ChatRequest,
    model: string,
    context: NativeChatContext,
  ): Promise<ChatResponse> {
    const combinedSystemPrompt = [params.systemPrompt, params.dynamicSystemPrompt?.trim()].filter(Boolean).join('\n\n') || undefined;
    const body: Record<string, unknown> = {
      model,
      input: context.input,
      stream: true,
      // Nothing continues from this response, so LM Studio keeps no copy of the chat.
      store: false,
      ...(combinedSystemPrompt ? { system_prompt: combinedSystemPrompt } : {}),
      ...(params.maxTokens ? { max_output_tokens: params.maxTokens } : {}),
      ...(mapNativeReasoningEffort(params.reasoningEffort) ? { reasoning: mapNativeReasoningEffort(params.reasoningEffort) } : {}),
    };

    if (params.beforeAttempt) await revalidateProviderAttempt(params.beforeAttempt);
      let response: Response;
    try {
      response = await this.nativeFetch(this.nativeChatUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          accept: 'text/event-stream',
          'content-type': 'application/json',
          ...this.nativeHeaders,
        },
        body: JSON.stringify(body),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
      } as RequestInit);
    } catch (err: unknown) {
      if (err instanceof ProviderAttemptDeniedError) throw err;
      throw normalizeProviderError(err, this.name, 'chat', 'request');
    }

    if (!response.ok) {
      throw await buildHttpError('LM Studio native chat', response, this.name, 'chat', 'request');
    }
    if (!response.body) {
      throw new ProviderError('LM Studio native chat returned no response body.', {
        statusCode: 502,
        provider: this.name,
        operation: 'chat',
        phase: 'response',
      });
    }

    let text = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let finalResult: NativeChatResult | undefined;
    let streamedError: ProviderError | undefined;

    await consumeSSE(response.body, (eventType, payload) => {
      if (eventType === 'reasoning.delta') {
        const delta = typeof payload['content'] === 'string' ? payload['content'] : '';
        if (delta) params.onDelta?.({ reasoning: delta });
        return;
      }

      if (eventType === 'message.delta') {
        const delta = typeof payload['content'] === 'string' ? payload['content'] : '';
        if (!delta) return;
        text += delta;
        params.onDelta?.({ content: delta });
        return;
      }

      if (eventType === 'error') {
        const error = payload['error'];
        if (error && typeof error === 'object') {
          const record = error as Record<string, unknown>;
          const message = typeof record['message'] === 'string' ? record['message'] : 'Unknown LM Studio streaming error';
          const code = typeof record['code'] === 'string' ? `${record['code']}: ` : '';
          streamedError = new ProviderError(`LM Studio native chat error: ${code}${message}`, {
            statusCode: 400,
            provider: this.name,
            operation: 'chat',
            phase: 'stream',
          });
        } else {
          streamedError = new ProviderError('LM Studio native chat returned a streaming error.', {
            statusCode: 400,
            provider: this.name,
            operation: 'chat',
            phase: 'stream',
          });
        }
        return;
      }

      if (eventType === 'chat.end') {
        const result = payload['result'];
        if (!result || typeof result !== 'object') return;
        finalResult = result as NativeChatResult;
        const stats = finalResult.stats;
        inputTokens = typeof stats?.input_tokens === 'number' ? stats.input_tokens : inputTokens;
        outputTokens = typeof stats?.total_output_tokens === 'number'
          ? stats.total_output_tokens
          : (typeof stats?.output_tokens === 'number' ? stats.output_tokens : outputTokens);
      }
    });

    if (streamedError) throw streamedError;
    if (!finalResult) {
      throw new ProviderError('LM Studio native chat stream ended without a final result.', {
        statusCode: 502,
        provider: this.name,
        operation: 'chat',
        phase: 'stream',
      });
    }

    if (!text) {
      text = extractNativeMessageText(finalResult.output);
    }

    return {
      content: text,
      toolCalls: [],
      usage: {
        inputTokens,
        outputTokens,
      },
      // LM Studio native chat API does not expose a finish_reason/status field;
      // no providerStopReason is available on this code path.
      stopReason: 'completed',
    };
  }

  private async chatViaResponses(
    params: ChatRequest,
    model: string,
  ): Promise<ChatResponse> {
    const tools = buildResponsesTools(params.tools);
    const reasoning = buildResponsesReasoning(params.reasoningEffort);
    const combinedInstructions = [params.systemPrompt?.trim(), params.dynamicSystemPrompt?.trim()].filter(Boolean).join('\n\n') || undefined;
    const body: Record<string, unknown> = {
      model,
      input: buildResponsesInput(params.messages),
      stream: true,
      store: false,
      ...(combinedInstructions ? { instructions: combinedInstructions } : {}),
      ...(params.maxTokens ? { max_output_tokens: params.maxTokens } : {}),
      ...(tools ? { tools, tool_choice: params.toolChoice === 'none' ? 'none' : 'auto', parallel_tool_calls: true } : {}),
      ...(reasoning ? { reasoning } : {}),
    };

    if (params.beforeAttempt) await revalidateProviderAttempt(params.beforeAttempt);
    let stream: LMStudioResponsesStream;
    try {
      // withRetry in chat() is the one retry owner; the SDK's own retries would multiply the requests made.
      stream = await this.responsesClient.create(body, { ...(params.signal !== undefined ? { signal: params.signal } : {}), ...(params.beforeAttempt ? { beforeAttempt: params.beforeAttempt } : {}), maxRetries: 0 });
    } catch (err: unknown) {
      if (err instanceof ProviderAttemptDeniedError) throw err;
      throw normalizeProviderError(err, this.name, 'chat', 'request');
    }

    let text = '';
    let reasoningSummary = '';
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let status = 'completed';
    let incompleteReason: string | undefined;
    let sawCompleted = false;
    const toolStarts = new Map<string, PartialToolCall>();
    const toolItemIds = new Map<string, string>();
    const toolArgs = new Map<string, string>();
    const toolCalls = new Map<string, ToolCall>();

    for await (const event of stream) {
      const record = toRecord(event);
      const type = typeof record['type'] === 'string' ? record['type'] : '';

      if (type === 'response.output_item.added') {
        const item = toRecord(record['item']);
        if (item['type'] !== 'function_call') continue;
        const callId = typeof item['call_id'] === 'string' ? item['call_id'] : '';
        const itemId = typeof item['id'] === 'string' ? item['id'] : '';
        if (!callId) continue;
        const partial: PartialToolCall = {
          index: toolStarts.size,
          id: callId,
          name: typeof item['name'] === 'string' ? item['name'] : undefined,
        };
        toolStarts.set(callId, partial);
        if (itemId) toolItemIds.set(itemId, callId);
        params.onDelta?.({ toolCalls: [partial] });
        continue;
      }

      if (type === 'response.output_text.delta') {
        const delta = typeof record['delta'] === 'string' ? record['delta'] : '';
        if (!delta) continue;
        text += delta;
        params.onDelta?.({ content: delta });
        continue;
      }

      if (type === 'response.reasoning_text.delta') {
        const delta = typeof record['delta'] === 'string' ? record['delta'] : '';
        if (!delta) continue;
        params.onDelta?.({ reasoning: delta });
        continue;
      }

      if (type === 'response.reasoning_summary_text.delta') {
        const delta = typeof record['delta'] === 'string' ? record['delta'] : '';
        if (!delta) continue;
        reasoningSummary += delta;
        continue;
      }

      if (type === 'response.function_call_arguments.delta') {
        const itemId = typeof record['item_id'] === 'string' ? record['item_id'] : '';
        const delta = typeof record['delta'] === 'string' ? record['delta'] : '';
        if (!itemId || !delta) continue;
        const callId = toolItemIds.get(itemId);
        if (!callId) continue;
        const partial = toolStarts.get(callId);
        if (!partial) continue;
        toolArgs.set(callId, `${toolArgs.get(callId) ?? ''}${delta}`);
        params.onDelta?.({
          toolCalls: [{
            index: partial.index,
            id: callId,
            name: partial.name,
            arguments: delta,
          }],
        });
        continue;
      }

      if (type === 'response.output_item.done') {
        const item = toRecord(record['item']);
        if (item['type'] !== 'function_call') continue;
        const callId = typeof item['call_id'] === 'string' ? item['call_id'] : '';
        const name = typeof item['name'] === 'string' ? item['name'] : '';
        const argumentsText = typeof item['arguments'] === 'string'
          ? item['arguments']
          : (toolArgs.get(callId) ?? '{}');
        if (!callId || !name) continue;
        toolCalls.set(callId, {
          id: callId,
          name,
          ...toolCallArgumentFields(argumentsText, { provider: this.name, toolName: name, callId }),
        });
        continue;
      }

      if (type === 'response.completed' || type === 'response.incomplete') {
        sawCompleted = true;
        const completed = toRecord(record['response']);
        status = typeof completed['status'] === 'string' ? completed['status'] : status;
        const incompleteReasonValue = toRecord(completed['incomplete_details'])['reason'];
        if (typeof incompleteReasonValue === 'string') incompleteReason = incompleteReasonValue;
        const usage = toRecord(completed['usage']);
        const input = typeof usage['input_tokens'] === 'number' ? usage['input_tokens'] : 0;
        const output = typeof usage['output_tokens'] === 'number' ? usage['output_tokens'] : 0;
        const inputDetails = toRecord(usage['input_tokens_details']);
        const cached = typeof inputDetails['cached_tokens'] === 'number' ? inputDetails['cached_tokens'] : 0;
        inputTokens = Math.max(0, input - cached);
        outputTokens = output;
        cacheReadTokens = cached;
        continue;
      }

      if (type === 'response.failed') {
        const failed = toRecord(record['response']);
        const error = toRecord(failed['error']);
        const code = typeof error['code'] === 'string' ? `${error['code']}: ` : '';
        const message = typeof error['message'] === 'string' ? error['message'] : 'Unknown failure';
        throw new ProviderError(`LM Studio Responses error: ${code}${message}`, {
          statusCode: 400,
          provider: this.name,
          operation: 'chat',
          phase: 'stream',
        });
      }
    }

    // A stream that ends without response.completed was cut off, and its text
    // is partial; reporting it as a finished turn would hide that.
    if (!sawCompleted) {
      throw new ProviderError('LM Studio Responses stream ended before the response completed.', {
        statusCode: 502,
        provider: this.name,
        operation: 'chat',
        phase: 'stream',
      });
    }
    const resolvedToolCalls = [...toolCalls.values()];
    const response: ChatResponse = {
      content: text,
      toolCalls: resolvedToolCalls,
      usage: {
        inputTokens,
        outputTokens,
        ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      },
      stopReason: mapLmStudioStopReason(status, resolvedToolCalls.length > 0, incompleteReason),
      ...(status !== 'completed' ? { providerStopReason: status } : {}),
    };

    if (reasoningSummary) {
      response.reasoningSummary = reasoningSummary;
    }

    return response;
  }
}
