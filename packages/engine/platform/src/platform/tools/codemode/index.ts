import { randomUUID } from 'node:crypto';
import { NONE } from '@goodvibes/judgment';
import { captureJudgmentPort } from '@goodvibes/engine/errors';
import type { Tool, ToolExecuteOptions, ToolResult } from '../../types/tools.js';
import type { ToolRegistry } from '../registry.js';
import { runRegisteredTool } from '../registry.js';
import type { ConfigManager } from '../../config/manager.js';
import type { ConversationManager } from '../../core/conversation.js';
import type { MediaGenerationRequest, MediaGenerationResult, MediaProviderRegistry } from '../../media/index.js';
import { codemodeClassify } from './classify-decision.js';
import {
  CODEMODE_DEFINITION,
  CODEMODE_TOOL_NAME,
  type CodemodeToolCatalogEntry,
} from './schema.js';
import { executeCodemodeScript, type CodemodeSandboxHost } from './sandbox.js';

export { CODEMODE_DEFINITION, CODEMODE_TOOL_NAME } from './schema.js';
export { codemodeClassify } from './classify-decision.js';
export {
  executeCodemodeScript,
  transpileCodemodeTypeScript,
  type CodemodeExecutionOptions,
  type CodemodeExecutionResult,
  type CodemodeImageOutput,
  type CodemodeSandboxHost,
} from './sandbox.js';

export type CodemodeImageGenerationRequest = MediaGenerationRequest & {
  readonly providerId?: string | undefined;
};

export interface CodemodeToolDeps {
  readonly registry: ToolRegistry;
  readonly configManager?: Pick<ConfigManager, 'get'> | undefined;
  readonly resolveConversation?: (() => ConversationManager | undefined) | undefined;
  readonly generateImage?: ((request: CodemodeImageGenerationRequest, lifetime?: { readonly signal?: AbortSignal | undefined }) => Promise<MediaGenerationResult>) | undefined;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_MEMORY_MB = 256;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_000;

function readCodemodeSettings(configManager?: Pick<ConfigManager, 'get'>): {
  readonly enabled: boolean;
  readonly timeoutMs: number;
  readonly maxMemoryMb: number;
  readonly maxOutputTokens: number;
} {
  if (!configManager) {
    return {
      enabled: true,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxMemoryMb: DEFAULT_MAX_MEMORY_MB,
      maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    };
  }
  const enabled = configManager.get('tools.codemode.enabled');
  const timeoutMs = configManager.get('tools.codemode.timeoutMs');
  const maxMemoryMb = configManager.get('tools.codemode.maxMemoryMb');
  const maxOutputTokens = configManager.get('tools.codemode.maxOutputTokens');
  return {
    enabled: typeof enabled === 'boolean' ? enabled : true,
    timeoutMs: typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS,
    maxMemoryMb: typeof maxMemoryMb === 'number' && Number.isFinite(maxMemoryMb) ? maxMemoryMb : DEFAULT_MAX_MEMORY_MB,
    maxOutputTokens:
      typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens)
        ? maxOutputTokens
        : DEFAULT_MAX_OUTPUT_TOKENS,
  };
}

/**
 * Create the sandboxed TypeScript `codemode` tool.
 *
 * Every nested tool call inside the script routes through `runRegisteredTool`
 * with the exact unmodified `executeOptions` passed to `execute`, so the real
 * 2-pass `/v1/systemone` gate, permission rules, and Pre/Post/Fail hooks apply
 * identically to direct tool calls.
 */
/**
 * Bridge a {@link MediaProviderRegistry} into `codemode`'s `models.generateImages(...)` helper.
 */
export function createCodemodeImageGenerator(
  mediaProviders: Pick<MediaProviderRegistry, 'resolveProvider'>,
): (request: CodemodeImageGenerationRequest, lifetime?: { readonly signal?: AbortSignal | undefined }) => Promise<MediaGenerationResult> {
  return async (request, lifetime) => {
    const provider = await mediaProviders.resolveProvider('generate', request.providerId, { output: 'image' });
    if (!provider || typeof provider.generate !== 'function') {
      throw new Error('No image-generation media provider is configured. Configure a media provider first.');
    }
    const { providerId: _providerId, ...generationRequest } = request;
    return provider.generate(generationRequest, lifetime);
  };
}

export function createCodemodeTool(deps: CodemodeToolDeps): Tool {
  const fallbackStore = new Map<string, unknown>();

  return {
    definition: CODEMODE_DEFINITION,
    async execute(args: Record<string, unknown>, options?: ToolExecuteOptions): Promise<ToolResult> {
      const callId = randomUUID();
      const settings = readCodemodeSettings(deps.configManager);
      if (!settings.enabled) {
        return {
          callId,
          success: false,
          error: 'The codemode tool is disabled in settings (tools.codemode.enabled = false).',
        };
      }

      const code = typeof args['code'] === 'string' ? args['code'] : '';
      if (!code.trim()) {
        return {
          callId,
          success: false,
          error: 'codemode requires a non-empty `code` string.',
        };
      }

      const requestedTimeout = typeof args['timeout_ms'] === 'number' && Number.isFinite(args['timeout_ms'])
        ? Math.floor(args['timeout_ms'])
        : settings.timeoutMs;
      const timeoutMs = Math.max(1_000, Math.min(settings.timeoutMs, requestedTimeout));

      const requestedTokens = typeof args['max_output_tokens'] === 'number' && Number.isFinite(args['max_output_tokens'])
        ? Math.floor(args['max_output_tokens'])
        : settings.maxOutputTokens;
      const maxOutputTokens = Math.max(500, Math.min(settings.maxOutputTokens, requestedTokens));

      const catalog: CodemodeToolCatalogEntry[] = deps.registry
        .list()
        .filter((tool) => tool.definition.name !== CODEMODE_TOOL_NAME)
        .map((tool) => ({
          name: tool.definition.name,
          description: tool.definition.description,
          category: tool.definition.category ?? 'read',
          parameters: tool.definition.parameters,
        }));

      const conversation = deps.resolveConversation?.();

      const host: CodemodeSandboxHost = {
        catalog,
        async invokeTool(toolName, toolArgs, execOpts): Promise<ToolResult> {
          if (toolName === CODEMODE_TOOL_NAME) {
            return {
              callId: randomUUID(),
              success: false,
              error: 'Recursive codemode calls are not permitted.',
            };
          }
          const nestedCallId = `cm_${randomUUID().slice(0, 12)}`;
          const result = await runRegisteredTool(nestedCallId, toolName, toolArgs, execOpts);
          if (!result) {
            return {
              callId: nestedCallId,
              success: false,
              error: `Tool "${toolName}" is not registered or cannot be invoked from this context.`,
            };
          }
          return result;
        },
        storeValue(key: string, value: unknown): void {
          if (conversation) {
            conversation.recordCodemodeStore({ [key]: value });
          } else {
            fallbackStore.set(key, structuredClone(value));
          }
        },
        loadValue(key: string): unknown {
          if (conversation) {
            const state = conversation.getCodemodeStore();
            return state[key];
          }
          return fallbackStore.get(key);
        },
        listStoreKeys(): readonly string[] {
          if (conversation) {
            return Object.keys(conversation.getCodemodeStore());
          }
          return [...fallbackStore.keys()];
        },
        async classify(prompt: string, labels: readonly string[], signal?: AbortSignal) {
          if (labels.length === 0) return { label: null };
          const { port } = captureJudgmentPort('tools.codemode.classify');
          const candidates = labels.map((label, index) => ({
            id: String(index),
            content: { label },
          }));
          const selection = await codemodeClassify.select(
            port,
            { prompt },
            candidates,
            { site: 'tools.codemode.classify', ...(signal ? { signal } : {}) },
          );
          if (!selection.chosen || selection.chosen === NONE) return { label: null };
          const idx = Number(selection.chosen);
          return {
            label: Number.isInteger(idx) && idx >= 0 && idx < labels.length ? labels[idx]! : null,
          };
        },
        ...(deps.generateImage
          ? {
              async generateImages(prompt: string, genOpts?: Record<string, unknown>, signal?: AbortSignal) {
                const generateImage = deps.generateImage!;
                const requestedProvider = typeof genOpts?.['providerId'] === 'string'
                  ? genOpts['providerId']
                  : typeof genOpts?.['provider'] === 'string'
                    ? genOpts['provider']
                    : undefined;
                const requestedModel = typeof genOpts?.['modelId'] === 'string'
                  ? genOpts['modelId']
                  : typeof genOpts?.['model'] === 'string'
                    ? genOpts['model']
                    : undefined;
                const extraOptions: Record<string, unknown> = {
                  ...(typeof genOpts?.['size'] === 'string' ? { size: genOpts['size'] } : {}),
                  ...(typeof genOpts?.['aspectRatio'] === 'string' ? { aspectRatio: genOpts['aspectRatio'] } : {}),
                };
                const generated = await generateImage(
                  {
                    prompt,
                    ...(requestedProvider ? { providerId: requestedProvider } : {}),
                    ...(requestedModel ? { modelId: requestedModel } : {}),
                    ...(Object.keys(extraOptions).length > 0 ? { options: extraOptions } : {}),
                  },
                  signal ? { signal } : {},
                );
                return generated.artifacts.map((item) => ({
                  mediaType: item.mimeType,
                  ...(item.dataBase64 ? { data: item.dataBase64 } : {}),
                  ...(item.filename ? { path: item.filename } : {}),
                  ...(item.uri ? { url: item.uri } : {}),
                }));
              },
            }
          : {}),
      };

      const execution = await executeCodemodeScript(code, host, {
        timeoutMs,
        maxMemoryMb: settings.maxMemoryMb,
        maxOutputTokens,
        executeOptions: options,
      });

      const result: ToolResult = {
        callId,
        success: execution.success,
        ...(execution.output ? { output: execution.output } : {}),
        ...(execution.error ? { error: execution.error } : {}),
        ...(execution.images.length > 0
          ? {
              images: execution.images.map((img, index) => ({
                path: `codemode-image-${index + 1}`,
                base64: img.data,
                mediaType: img.mediaType,
                description: `Image ${index + 1} emitted by codemode script`,
              })),
            }
          : {}),
      };
      return result;
    },
  };
}
