/**
 * QuickJS-WASM isolated plugin host facade for `untrusted` and `limited` plugins.
 *
 * Security invariants:
 * - Zero host `process`, `Bun`, `fs`, `child_process`, `fetch`, or `require` inside VM.
 * - Transitive source pre-validation with `Bun.Transpiler` permits ONLY relative `./`/`../`
 *   imports confined strictly inside `pluginDir` (no bare/node/bun specifiers, no symlink escape).
 * - Heap cap `64 MiB`, stack cap `256 KiB`, per-invocation interrupt deadline (`10s` default).
 * - Prototype-safe value marshaling + stamped `PluginTierRefusalError` sentinel propagation.
 */

export {
  ALLOWED_PLUGIN_EXTENSIONS,
  BARE_BEDROCK_MODEL_ID_RE,
  DEFAULT_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  DEFAULT_PLUGIN_HOST_FETCH_TIMEOUT_MS,
  DEFAULT_UI_PROMPT_TIMEOUT_MS,
  LIMITED_PLUGIN_MEMORY_BYTES,
  LIMITED_PLUGIN_STACK_BYTES,
  LIMITED_PLUGIN_TIMEOUT_MS,
  MAX_CHANNEL_WEBHOOK_BODY_BYTES,
  MAX_LIMITED_PLUGIN_FILE_BYTES,
  MAX_PANEL_ACTIONS,
  MAX_PANEL_SECTIONS,
  MAX_PLUGIN_HOST_EXEC_BYTES,
  MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FETCH_BYTES,
  MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FS_BYTES,
  MAX_SANDBOX_CONCURRENT_HOST_CALLS,
  MAX_SANDBOX_CONCURRENT_UI_PROMPTS,
  MAX_SANDBOX_EVENT_DEPTH,
  MAX_SANDBOX_EVENTS_PER_WINDOW,
  MAX_SANDBOX_HOST_CALLS_PER_WINDOW,
  MAX_SANDBOX_PENDING_EVENTS,
  MAX_SANDBOX_UI_PROMPTS_PER_WINDOW,
  MAX_UI_PROMPT_WAIT_MS,
  PLUGIN_CHANNEL_WEBHOOK_PREFIX,
  PLUGIN_COMMAND_NAME_RE,
  PLUGIN_PROVIDER_NAME_RE,
  PLUGIN_TOOL_NAME_RE,
  RESERVED_BUILTIN_MODEL_PREFIXES,
  RESERVED_BUILTIN_PROVIDER_IDS,
  SANDBOX_EVENT_WINDOW_MS,
  SANDBOX_HOST_CALL_WINDOW_MS,
  SANDBOX_UI_PROMPT_WINDOW_MS,
  containsSecretReference,
  isPluginEventEmissionAllowed,
  isPluginEventSubscriptionAllowed,
  normalizePanelRenderOutput,
  normalizePluginCommandName,
  validatePluginChannelWebhookPath,
  validatePluginProviderRegistration,
  validatePluginVirtualModelRegistration,
  type BridgedPluginChannel,
  type BridgedPluginCommand,
  type BridgedPluginGatewayMethod,
  type BridgedPluginHook,
  type BridgedPluginHookAction,
  type BridgedPluginHookType,
  type BridgedPluginHostCallbacks,
  type BridgedPluginPanel,
  type BridgedPluginProvider,
  type BridgedPluginTool,
  type BridgedPluginVirtualModel,
  type LoadLimitedPluginOptions,
  type PluginHostExecOptions,
  type PluginHostExecResult,
  type PluginHostFetchInit,
  type PluginHostFetchResponse,
  type PluginPanelAction,
  type PluginPanelActionStyle,
  type PluginPanelRenderedOutput,
  type PluginPanelRenderValue,
  type PluginPanelSection,
  type PluginStructuredPanelContent,
  type SandboxedPluginInstance,
} from './validators.ts';

export {
  assertPluginAllowedDomain,
  assertPluginAllowedPath,
  isPluginDomainAllowed,
  normalizePluginRelativePath,
} from './path-domain-guard.ts';

export {
  assertNoPluginImportMacros,
  bundleLimitedPluginSource,
} from './bundler.ts';

export { loadLimitedPluginInSandbox } from './quickjs-loader.ts';
