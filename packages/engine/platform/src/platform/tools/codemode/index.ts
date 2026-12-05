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
  CODEMODE_CLASSIFY_DEFINITION,
  CODEMODE_CLASSIFY_TOOL_NAME,
  CODEMODE_DEFINITION,
  CODEMODE_GENERATE_IMAGES_DEFINITION,
  CODEMODE_GENERATE_IMAGES_TOOL_NAME,
  CODEMODE_TOOL_NAME,
  type CodemodeToolCatalogEntry,
} from './schema.js';
import {
  cleanupCodemodeSpillFiles,
  executeCodemodeScript,
  type CodemodeSandboxHost,
} from './sandbox.js';

export {
  CODEMODE_CLASSIFY_DEFINITION,
  CODEMODE_CLASSIFY_TOOL_NAME,
  CODEMODE_DEFINITION,
  CODEMODE_GENERATE_IMAGES_DEFINITION,
  CODEMODE_GENERATE_IMAGES_TOOL_NAME,
  CODEMODE_TOOL_NAME,
} from './schema.js';
export { codemodeClassify } from './classify-decision.js';
export {
  CODEMODE_MAX_BUFFERED_OUTPUT_CHARS,
  CODEMODE_MAX_CONSOLE_LINES,
  CODEMODE_MAX_IMAGE_DATA_CHARS,
  CODEMODE_MAX_IMAGES,
  CODEMODE_MAX_TEXT_OUTPUTS,
  CODEMODE_MAX_TOTAL_IMAGE_CHARS,
  CODEMODE_MAX_TRACKED_SPILL_FILES,
  CODEMODE_SPILL_TTL_MS,
  cleanupCodemodeSpillFile,
  cleanupCodemodeSpillFiles,
  executeCodemodeScript,
  getTrackedCodemodeSpillCount,
  reapStaleCodemodeSpillFiles,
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
  /** Optional custom directory for spill files (defaults to `os.tmpdir()`). */
  readonly spillDir?: string | undefined;
  /** Optional session key tagging spill files for teardown GC via `cleanupCodemodeSpillFiles`. */
  readonly spillSessionKey?: string | undefined;
  /** Optional hook called with a teardown callback that removes this tool instance's spill files. */
  readonly onRegisterCleanup?: ((cleanup: () => void) => void) | undefined;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_MEMORY_MB = 256;
const DEFAULT_MAX_OUTPUT_TOKENS = 8_000;

interface RegisteredCodemodeNestedTools {
  classifyTool?: Tool | undefined;
  generateImagesTool?: Tool | undefined;
}

const registeredNestedTools = new WeakMap<ToolRegistry, RegisteredCodemodeNestedTools>();

function registerNestedGateTools(deps: CodemodeToolDeps): void {
  const registry = deps.registry;
  if (typeof registry.register !== 'function' || typeof registry.unregister !== 'function') {
    return;
  }

  let slot = registeredNestedTools.get(registry);
  if (!slot) {
    slot = {};
    registeredNestedTools.set(registry, slot);
  }

  if (slot.classifyTool) {
    registry.unregister(CODEMODE_CLASSIFY_TOOL_NAME, slot.classifyTool);
    slot.classifyTool = undefined;
  }
  const classifyTool: Tool = {
    definition: CODEMODE_CLASSIFY_DEFINITION,
    async execute(toolArgs: Record<string, unknown>, toolOpts?: ToolExecuteOptions): Promise<ToolResult> {
      const callId = toolOpts?.callId ?? randomUUID();
      const prompt = typeof toolArgs['prompt'] === 'string' ? toolArgs['prompt'] : '';
      const rawLabels = Array.isArray(toolArgs['labels']) ? toolArgs['labels'] : [];
      const labels = rawLabels.filter((entry): entry is string => typeof entry === 'string');
      if (labels.length === 0) {
        return { callId, success: true, output: JSON.stringify({ label: null }) };
      }
      const { port } = captureJudgmentPort('tools.codemode.classify');
      const candidates = labels.map((label, index) => ({
        id: String(index),
        content: { label },
      }));
      const selection = await codemodeClassify.select(
        port,
        { prompt },
        candidates,
        { site: 'tools.codemode.classify', ...(toolOpts?.signal ? { signal: toolOpts.signal } : {}) },
      );
      if (!selection.chosen || selection.chosen === NONE) {
        return { callId, success: true, output: JSON.stringify({ label: null }) };
      }
      const idx = Number(selection.chosen);
      const label = Number.isInteger(idx) && idx >= 0 && idx < labels.length ? labels[idx]! : null;
      return { callId, success: true, output: JSON.stringify({ label }) };
    },
  };
  if (!registry.has(CODEMODE_CLASSIFY_TOOL_NAME)) {
    registry.register(classifyTool);
    slot.classifyTool = classifyTool;
  }

  if (slot.generateImagesTool) {
    registry.unregister(CODEMODE_GENERATE_IMAGES_TOOL_NAME, slot.generateImagesTool);
    slot.generateImagesTool = undefined;
  }
  if (deps.generateImage) {
    const generateImage = deps.generateImage;
    const generateImagesTool: Tool = {
      definition: CODEMODE_GENERATE_IMAGES_DEFINITION,
      async execute(toolArgs: Record<string, unknown>, toolOpts?: ToolExecuteOptions): Promise<ToolResult> {
        const callId = toolOpts?.callId ?? randomUUID();
        const prompt = typeof toolArgs['prompt'] === 'string' ? toolArgs['prompt'] : '';
        const requestedProvider = typeof toolArgs['providerId'] === 'string' ? toolArgs['providerId'] : undefined;
        const requestedModel = typeof toolArgs['modelId'] === 'string' ? toolArgs['modelId'] : undefined;
        const extraOptions: Record<string, unknown> = {
          ...(typeof toolArgs['size'] === 'string' ? { size: toolArgs['size'] } : {}),
          ...(typeof toolArgs['aspectRatio'] === 'string' ? { aspectRatio: toolArgs['aspectRatio'] } : {}),
        };
        const generated = await generateImage(
          {
            prompt,
            ...(requestedProvider ? { providerId: requestedProvider } : {}),
            ...(requestedModel ? { modelId: requestedModel } : {}),
            ...(Object.keys(extraOptions).length > 0 ? { options: extraOptions } : {}),
          },
          toolOpts?.signal ? { signal: toolOpts.signal } : {},
        );
        const mapped = generated.artifacts.map((item) => ({
          mediaType: item.mimeType,
          ...(item.dataBase64 ? { data: item.dataBase64 } : {}),
          ...(item.filename ? { path: item.filename } : {}),
          ...(item.uri ? { url: item.uri } : {}),
        }));
        return { callId, success: true, output: JSON.stringify(mapped) };
      },
    };
    if (!registry.has(CODEMODE_GENERATE_IMAGES_TOOL_NAME)) {
      registry.register(generateImagesTool);
      slot.generateImagesTool = generateImagesTool;
    }
  }
}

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

/**
 * Create the sandboxed TypeScript `codemode` tool.
 *
 * Every nested tool call — including `models.classify` and `models.generateImages` —
 * routes through `runRegisteredTool` with the exact unmodified `executeOptions`
 * passed to `execute`, so the real 2-pass `/v1/systemone` gate, permission rules,
 * and Pre/Post/Fail hooks apply identically to direct tool calls.
 */
export function createCodemodeTool(deps: CodemodeToolDeps): Tool {
  const fallbackStore = new Map<string, unknown>();
  const spillSessionKey = deps.spillSessionKey ?? `codemode-session-${randomUUID()}`;
  registerNestedGateTools(deps);
  deps.onRegisterCleanup?.(() => {
    cleanupCodemodeSpillFiles(spillSessionKey);
  });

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
        .filter((tool) => tool.definition.name !== CODEMODE_TOOL_NAME && tool.definition.nestedOnly !== true)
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
          if (execOpts?.signal?.aborted) {
            return {
              callId: randomUUID(),
              success: false,
              cancelled: true,
              error: 'Codemode execution aborted.',
            };
          }
          const nestedCallId = `cm_${randomUUID().slice(0, 12)}`;
          // Pass the exact `options` object received by `codemode.execute` so
          // `currentToolExecutions` / `ordinaryCallRegistries` WeakMaps resolve
          // the real ToolRegistry and its PermissionManager owner, while
          // forwarding `execOpts?.signal` (`localSignal`) via `signalOverride`
          // so codemode timeout/exit immediately aborts hung nested tools.
          const result = await runRegisteredTool(nestedCallId, toolName, toolArgs, options, execOpts?.signal);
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
            const entry = Object.create(null) as Record<string, unknown>;
            entry[key] = value;
            conversation.recordCodemodeStore(entry);
          } else {
            fallbackStore.set(key, structuredClone(value));
          }
        },
        loadValue(key: string): unknown {
          if (conversation) {
            const state = conversation.getCodemodeStore();
            return Object.hasOwn(state, key) ? state[key] : undefined;
          }
          return fallbackStore.get(key);
        },
        listStoreKeys(): readonly string[] {
          if (conversation) {
            const state = conversation.getCodemodeStore();
            return Object.keys(state).filter((k) => Object.hasOwn(state, k));
          }
          return [...fallbackStore.keys()];
        },
        async classify(prompt: string, labels: readonly string[], signal?: AbortSignal) {
          if (signal?.aborted) {
            throw new Error('Codemode execution aborted.');
          }
          const nestedCallId = `cm_cls_${randomUUID().slice(0, 12)}`;
          const gated = await runRegisteredTool(
            nestedCallId,
            CODEMODE_CLASSIFY_TOOL_NAME,
            { prompt, labels: [...labels] },
            options,
            signal,
          );
          if (!gated) {
            throw new Error(
              'models.classify was not run: the codemode call was not admitted through a tool permission owner.',
            );
          }
          if (!gated.success) {
            throw new Error(gated.error ?? 'models.classify was denied by the tool permission gate.');
          }
          const parsed = gated.output ? (JSON.parse(gated.output) as { readonly label?: unknown; readonly confidence?: unknown }) : {};
          return {
            label: typeof parsed.label === 'string' ? parsed.label : null,
            ...(typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
              ? { confidence: parsed.confidence }
              : {}),
          };
        },
        ...(deps.generateImage
          ? {
              async generateImages(prompt: string, genOpts?: Record<string, unknown>, signal?: AbortSignal) {
                if (signal?.aborted) {
                  throw new Error('Codemode execution aborted.');
                }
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
                const size = typeof genOpts?.['size'] === 'string' ? genOpts['size'] : undefined;
                const aspectRatio = typeof genOpts?.['aspectRatio'] === 'string' ? genOpts['aspectRatio'] : undefined;
                const nestedCallId = `cm_img_${randomUUID().slice(0, 12)}`;
                const gated = await runRegisteredTool(
                  nestedCallId,
                  CODEMODE_GENERATE_IMAGES_TOOL_NAME,
                  {
                    prompt,
                    ...(requestedProvider ? { providerId: requestedProvider } : {}),
                    ...(requestedModel ? { modelId: requestedModel } : {}),
                    ...(size ? { size } : {}),
                    ...(aspectRatio ? { aspectRatio } : {}),
                  },
                  options,
                  signal,
                );
                if (!gated) {
                  throw new Error(
                    'models.generateImages was not run: the codemode call was not admitted through a tool permission owner.',
                  );
                }
                if (!gated.success) {
                  throw new Error(gated.error ?? 'models.generateImages was denied by the tool permission gate.');
                }
                const parsed = gated.output
                  ? (JSON.parse(gated.output) as ReadonlyArray<{
                      readonly mediaType: string;
                      readonly data?: string | undefined;
                      readonly path?: string | undefined;
                      readonly url?: string | undefined;
                    }>)
                  : [];
                return Array.isArray(parsed) ? parsed : [];
              },
            }
          : {}),
      };

      const execution = await executeCodemodeScript(code, host, {
        timeoutMs,
        maxMemoryMb: settings.maxMemoryMb,
        maxOutputTokens,
        executeOptions: options,
        spillSessionKey,
        ...(deps.spillDir !== undefined ? { spillDir: deps.spillDir } : {}),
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
