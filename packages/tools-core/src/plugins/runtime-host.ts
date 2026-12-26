/**
 * Live Sandboxed Plugin Runtime Host facade.
 *
 * Composes `listInstalledBundles`, `PluginTrustStore`, `capturePluginDirectorySnapshot`,
 * `planBundleActivation`, `createBundleCapabilityGuard`, `loadLimitedPluginInSandbox`,
 * and `BundleActivationLoader` to run installed third-party plugins strictly inside
 * isolated QuickJS-WASM sandboxes and activate verified `skill`, `hook-pack`, and
 * `policy-pack` bundles with fail-closed tamper detection, managed-policy kill switch,
 * capability enforcement on every invocation, full 10-surface PluginAPI bridging,
 * immediate VM disposal on unload, and atomic hot reload.
 */

export {
  BundleActivationLoader,
  isPluginHookStage,
  matchesHookPackPredicate,
  matchesPluginHookPattern,
  parseHookPackBundleFromDir,
  parsePolicyPackBundleFromDir,
  parseSkillBundleFromDir,
  PLUGIN_HOOK_STAGES,
  type ActivatedHookPackBundle,
  type ActivatedHookPackEntry,
  type ActivatedPolicyPackBundle,
  type ActivatedSkillBundle,
  type ActivatedSkillEntry,
  type BundleActivationCallbacks,
  type BundleActivationLoaderOptions,
  type BundleRuntimeStatusEntry,
  type HookPackEntryAction,
  type HookPackEntryType,
  type NonPluginBundleKind,
  type PluginHookStage,
} from './bundle-activation.ts';

export {
  jsonSchemaToZod,
  MAX_PLUGIN_EVENT_DEPTH,
  MAX_PLUGIN_EVENT_PENDING,
  MAX_PLUGIN_EVENTS_PER_WINDOW,
  PLUGIN_EVENT_WINDOW_MS,
  type PluginCommandInvokeContext,
  type PluginCommandInvokeResult,
  type PluginEventEmitResult,
  type PluginHookCommandRequest,
  type PluginHookCommandResult,
  type PluginHookRunEntry,
  type PluginHookRunResult,
  type PluginHostEventListener,
  type PluginPanelActionResult,
  type PluginPanelInvokeContext,
  type PluginPanelRenderResult,
  type PluginRuntimeChannelRegistration,
  type PluginRuntimeCommandRegistration,
  type PluginRuntimeEventSubscription,
  type PluginRuntimeGatewayMethodRegistration,
  type PluginRuntimeHookRegistration,
  type PluginRuntimeHostCallbacks,
  type PluginRuntimeHostOptions,
  type PluginRuntimePanelRegistration,
  type PluginRuntimeProviderRegistration,
  type PluginRuntimeState,
  type PluginRuntimeStatus,
  type PluginRuntimeToolRegistration,
  type PluginRuntimeUiNotification,
  type PluginRuntimeUiPromptRequest,
  type PluginRuntimeVirtualModelRegistration,
  type PluginToolInvokeContext,
} from './schema-zod.ts';

export { PluginRuntimeHost } from './host.ts';
export { panelNamed } from './host-dispatch.ts';
export { runForPlugin } from './host-calls.ts';
export {
  getActivePluginWorkspaceRoot,
  normalizePluginWorkspaceRoot,
  runWithPluginWorkspaceRoot,
} from './workspace-context.ts';
