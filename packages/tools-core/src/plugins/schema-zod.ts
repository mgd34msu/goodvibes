import { z } from 'zod';
import { RISK_CLASSES, type HookRunWatcher, type PluginQuestion, type RiskClass } from '@goodvibes/contracts';
import type { RuleWarning } from '@goodvibes/policy';
import { roundLongNumbers } from '@goodvibes/redaction';
import type { JsonSchemaObject } from '../json-schema.ts';
import type { BundleActivationCallbacks, PluginHookStage } from './bundle-activation.ts';
import type { BundleCapabilities, BundleCapabilityGuard, BundleKind, BundleManifestV1 } from './bundles.ts';
import type { EventsForPlugin } from './host-calls.ts';
import type {
  BridgedPluginHookAction,
  BridgedPluginHookType,
  BridgedPluginHostCallbacks,
  PluginPanelRenderedOutput,
  PluginPanelSlot,
  PluginStructuredPanelContent,
  SandboxedPluginInstance,
} from './sandbox-worker.ts';
import type { PluginTrustTier } from './trust.ts';

export const MAX_PLUGIN_EVENT_DEPTH = 8;

export const RISK_CLASS_SET = new Set<string>(RISK_CLASSES);
const MAX_JSON_SCHEMA_DEPTH = 16;

/**
 * Compile a plugin-declared JSON Schema into a runtime Zod validator instead of
 * collapsing it to `z.record(z.string(), z.unknown())`.
 */
export function jsonSchemaToZod(schema: JsonSchemaObject, depth = 0): z.ZodTypeAny {
  if (depth > MAX_JSON_SCHEMA_DEPTH) {
    return z.unknown();
  }

  const anyOf = Array.isArray(schema['anyOf'])
    ? schema['anyOf']
    : Array.isArray(schema['oneOf'])
      ? schema['oneOf']
      : undefined;
  if (anyOf && anyOf.length > 0) {
    const branches = anyOf
      .filter((b): b is JsonSchemaObject => Boolean(b && typeof b === 'object' && !Array.isArray(b)))
      .map((b) => jsonSchemaToZod(b, depth + 1));
    if (branches.length === 1) return branches[0]!;
    if (branches.length >= 2) {
      return z.union([branches[0]!, branches[1]!, ...branches.slice(2)]);
    }
  }

  if (Array.isArray(schema['enum']) && schema['enum'].length > 0) {
    const allStrings = schema['enum'].every((v): v is string => typeof v === 'string');
    if (allStrings && schema['enum'].length >= 1) {
      const vals = schema['enum'] as [string, ...string[]];
      return z.enum(vals);
    }
    const literals = schema['enum']
      .filter((v): v is string | number | boolean | null =>
        typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null,
      )
      .map((v) => z.literal(v));
    if (literals.length === 1) return literals[0]!;
    if (literals.length >= 2) {
      return z.union([literals[0]!, literals[1]!, ...literals.slice(2)]);
    }
  }

  const rawType = typeof schema['type'] === 'string' ? schema['type'].toLowerCase() : undefined;

  switch (rawType) {
    case 'string': {
      let s = z.string();
      if (typeof schema['minLength'] === 'number' && Number.isInteger(schema['minLength']) && schema['minLength'] >= 0) {
        s = s.min(schema['minLength']);
      }
      if (typeof schema['maxLength'] === 'number' && Number.isInteger(schema['maxLength']) && schema['maxLength'] >= 0) {
        s = s.max(schema['maxLength']);
      }
      return s;
    }
    case 'number':
    case 'integer': {
      let n = z.number();
      if (rawType === 'integer') n = n.int();
      if (typeof schema['minimum'] === 'number' && Number.isFinite(schema['minimum'])) {
        n = n.min(schema['minimum']);
      }
      if (typeof schema['maximum'] === 'number' && Number.isFinite(schema['maximum'])) {
        n = n.max(schema['maximum']);
      }
      // A long number is checked like one of JavaScript's and passed on with all its digits.
      return z.unknown().superRefine((value, ctx) => {
        const checked = n.safeParse(roundLongNumbers(value));
        for (const issue of checked.error?.issues ?? []) ctx.addIssue(issue);
      });
    }
    case 'boolean':
      return z.boolean();
    case 'null':
      return z.null();
    case 'array': {
      const itemsRaw = schema['items'];
      const itemSchema =
        itemsRaw && typeof itemsRaw === 'object' && !Array.isArray(itemsRaw)
          ? jsonSchemaToZod(itemsRaw as JsonSchemaObject, depth + 1)
          : z.unknown();
      return z.array(itemSchema);
    }
    case 'object':
    default: {
      const propsRaw = schema['properties'];
      const hasProps = Boolean(propsRaw && typeof propsRaw === 'object' && !Array.isArray(propsRaw));
      if (!hasProps && rawType !== 'object') {
        return z.unknown();
      }
      const reqSet = new Set<string>(
        Array.isArray(schema['required'])
          ? schema['required'].filter((r): r is string => typeof r === 'string')
          : [],
      );
      const shape: Record<string, z.ZodTypeAny> = {};
      if (hasProps) {
        for (const [k, propSchema] of Object.entries(propsRaw as Record<string, unknown>)) {
          const fieldZod =
            propSchema && typeof propSchema === 'object' && !Array.isArray(propSchema)
              ? jsonSchemaToZod(propSchema as JsonSchemaObject, depth + 1)
              : z.unknown();
          shape[k] = reqSet.has(k) ? fieldZod : fieldZod.optional();
        }
      }
      const obj = z.object(shape);
      return schema['additionalProperties'] === false ? obj.strict() : obj.passthrough();
    }
  }
}

export interface PluginToolInvokeContext {
  readonly sessionId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

export interface PluginPanelInvokeContext {
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

export interface PluginRuntimeToolRegistration {
  readonly pluginId: string;
  readonly name: string;
  readonly description: string;
  readonly riskClass: RiskClass;
  readonly grantedCapabilities?: readonly string[] | undefined;
  readonly schema: Record<string, unknown>;
  readonly inputSchema: JsonSchemaObject;
  readonly zodSchema: z.ZodTypeAny;
  execute(args: Record<string, unknown>, toolCtx?: PluginToolInvokeContext): Promise<unknown>;
}

export interface PluginCommandInvokeContext {
  readonly print?: ((line: string) => void) | undefined;
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface PluginCommandInvokeResult {
  readonly pluginId: string;
  readonly command: string;
  readonly result: unknown;
  readonly output: readonly string[];
}

export interface PluginRuntimeCommandRegistration {
  readonly pluginId: string;
  readonly name: string;
  readonly description: string;
  execute(
    args: string,
    print: (line: string) => void,
    cmdCtx?: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
}

export interface PluginRuntimeHookRegistration {
  readonly pluginId: string;
  readonly pattern: string;
  readonly type: BridgedPluginHookType;
  readonly command?: string | undefined;
  readonly prompt?: string | undefined;
  readonly match?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly action?: BridgedPluginHookAction | undefined;
  readonly message?: string | undefined;
  invoke(payload: unknown): Promise<unknown>;
}

export interface PluginHookRunEntry {
  readonly pluginId: string;
  readonly pattern: string;
  readonly source: 'plugin' | 'hook-pack';
  readonly result?: unknown;
  readonly error?: string | undefined;
}

export interface PluginHookRunResult {
  readonly stage: PluginHookStage;
  readonly allowed: boolean;
  readonly reason?: string | undefined;
  readonly additionalContext?: string | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
  readonly invoked: number;
  readonly results: readonly PluginHookRunEntry[];
  /** What hooks warn of before there is a chat. In a chat, `onHookWarning` gets it. */
  readonly warnings?: readonly RuleWarning[] | undefined;
}

export interface PluginHookCommandRequest {
  readonly bundleId: string;
  readonly hookId: string;
  readonly stage: PluginHookStage;
  readonly command: string;
  readonly cwd: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** Without it, the command runs to its end. */
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly requireOsContainment?: boolean | undefined;
  readonly readOnlyCwd?: boolean | undefined;
}

export interface PluginHookCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
  /** It wrote more than is kept of its answer. */
  readonly truncated?: boolean | undefined;
}

export interface PluginRuntimeProviderRegistration {
  readonly pluginId: string;
  readonly trustTier: PluginTrustTier;
  readonly name: string;
  readonly baseURL: string;
  readonly models: readonly unknown[];
  readonly config: Readonly<Record<string, unknown>>;
}

export interface PluginRuntimeVirtualModelRegistration {
  readonly pluginId: string;
  readonly trustTier: PluginTrustTier;
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly providerName?: string | undefined;
  route(ctx: unknown): Promise<unknown>;
}

export interface PluginRuntimeGatewayMethodRegistration {
  readonly pluginId: string;
  readonly id: string;
  readonly method: string;
  readonly access: 'public' | 'authenticated' | 'operator' | 'internal';
  readonly transport: readonly ('internal' | 'http' | 'ws' | 'ipc')[];
  readonly descriptor: Readonly<Record<string, unknown>>;
  invoke(args: unknown): Promise<unknown>;
}

export interface PluginRuntimeChannelRegistration {
  readonly pluginId: string;
  readonly id: string;
  readonly surface: string;
  readonly webhookPath: string;
  handleWebhook(body: string, headers: Record<string, string>, query?: Record<string, string>): Promise<unknown>;
  send?(message: unknown): Promise<unknown>;
}

export interface PluginRuntimePanelRegistration {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly slot?: PluginPanelSlot | undefined;
  readonly description?: string | undefined;
  readonly hasActions?: boolean | undefined;
  render(width: number, height: number): Promise<string>;
  renderStructured?(width: number, height: number): Promise<PluginPanelRenderedOutput>;
  onAction?: ((actionId: string, payload?: unknown) => Promise<unknown>) | undefined;
}

export interface PluginPanelRenderResult {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly slot?: PluginPanelSlot | undefined;
  readonly description?: string | undefined;
  readonly content: string;
  readonly structured?: PluginStructuredPanelContent | undefined;
  /** The plugin's own style sheet, when the panel has a page. */
  readonly styleSheet?: string | undefined;
  readonly hasActions: boolean;
  readonly width: number;
  readonly height: number;
}

export interface PluginPanelActionResult {
  readonly pluginId: string;
  readonly panelId: string;
  readonly actionId: string;
  readonly result: unknown;
}

export interface PluginRuntimeEventSubscription {
  readonly pluginId: string;
  readonly eventName: string;
}

export interface PluginEventEmitResult {
  readonly eventName: string;
  readonly sourcePluginId: string;
  readonly delivered: number;
  readonly dropped: boolean;
  readonly reason?: string | undefined;
  readonly errors: readonly string[];
}

export type PluginHostEventListener = (
  payload: unknown,
  meta: { readonly eventName: string; readonly sourcePluginId: string },
) => Promise<void> | void;

export interface PluginRuntimeUiNotification {
  readonly pluginId: string;
  readonly kind: 'notify' | 'status' | 'widget';
  readonly message: string;
  readonly level?: string | undefined;
  readonly key?: string | undefined;
}

export type PluginRuntimeUiPromptRequest = Omit<PluginQuestion, 'promptId'>;

/** What takes the place of the service's own files, requests, programs and storage of a plugin. */
type PluginHostStandIns = Pick<BridgedPluginHostCallbacks, Extract<keyof BridgedPluginHostCallbacks, `host${string}`>>;

type NeverRunAnswer = { readonly blocked: boolean; readonly reason?: string | undefined } | string | undefined;

export interface PluginRuntimeHostCallbacks extends BundleActivationCallbacks, PluginHostStandIns {
  readonly registerTool?: ((tool: PluginRuntimeToolRegistration) => void) | undefined;
  readonly unregisterTool?: ((name: string, pluginId: string) => void) | undefined;
  readonly registerCommand?: ((command: PluginRuntimeCommandRegistration) => void) | undefined;
  readonly unregisterCommand?: ((name: string, pluginId: string) => void) | undefined;
  readonly registerHook?: ((hook: PluginRuntimeHookRegistration) => void) | undefined;
  readonly unregisterHook?: ((pattern: string, pluginId: string, hook: PluginRuntimeHookRegistration) => void) | undefined;
  readonly registerProvider?: ((provider: PluginRuntimeProviderRegistration) => void) | undefined;
  readonly unregisterProvider?: ((name: string, pluginId: string) => void) | undefined;
  readonly registerVirtualModel?: ((model: PluginRuntimeVirtualModelRegistration) => void) | undefined;
  readonly unregisterVirtualModel?: ((id: string, pluginId: string) => void) | undefined;
  readonly registerGatewayMethod?: ((method: PluginRuntimeGatewayMethodRegistration) => void) | undefined;
  readonly unregisterGatewayMethod?: ((id: string, pluginId: string) => void) | undefined;
  readonly registerChannelPlugin?: ((channel: PluginRuntimeChannelRegistration) => void) | undefined;
  readonly unregisterChannelPlugin?: ((id: string, pluginId: string) => void) | undefined;
  readonly registerPanel?: ((panel: PluginRuntimePanelRegistration) => void) | undefined;
  readonly unregisterPanel?: ((id: string, pluginId: string) => void) | undefined;
  readonly onEvent?: ((subscription: PluginRuntimeEventSubscription) => void) | undefined;
  readonly offEvent?: ((eventName: string, pluginId: string, subscription: PluginRuntimeEventSubscription) => void) | undefined;
  readonly emitEvent?: ((eventName: string, payload: unknown, sourcePluginId: string) => Promise<void> | void) | undefined;
  readonly uiNotify?: ((notification: PluginRuntimeUiNotification) => void) | undefined;
  /** Asks the user. `over` is aborted when the plugin doesn't wait for the answer any more. */
  readonly uiPrompt?: ((
    request: PluginRuntimeUiPromptRequest,
    over: AbortSignal,
  ) => Promise<string | boolean | undefined> | string | boolean | undefined) | undefined;
  /** Told of every hook that runs a command or a plugin's own code, so that the user sees it run and can end it. */
  readonly onHookRun?: HookRunWatcher | undefined;
  /** What a hook warns of, for the chat it runs in. */
  readonly onHookWarning?: ((sessionId: string, warning: RuleWarning) => void) | undefined;
  readonly runHookCommand?: ((request: PluginHookCommandRequest) => Promise<PluginHookCommandResult> | PluginHookCommandResult) | undefined;
  /** `stop` ends a check that takes long, and then the command isn't run. */
  readonly checkNeverRun?: ((command: string, cwd?: string, stop?: AbortSignal) => NeverRunAnswer | Promise<NeverRunAnswer>) | undefined;
  /** With what `pluginLogName` gives for the plugin or pack. */
  readonly log?: ((logName: string, level: string, message: string, leftOut?: number) => void) | undefined;
  /** The folders attached to a session besides its own. */
  readonly attachedFoldersOf?: ((sessionId: string) => readonly string[]) | undefined;
  readonly getConfig?: ((pluginId: string, key: string) => unknown) | undefined;
  /** An instance has ended, or did not come up. What it showed goes with it. */
  readonly onPluginUnloaded?: ((pluginId: string, reason?: string) => void) | undefined;
  /** One is in another state than before, for example when it begins and when it is up, or has other tools. */
  readonly onPluginStatus?: ((status: PluginRuntimeStatus) => void) | undefined;
  /** One that is being loaded waits for an answer of the user, or doesn't any more. */
  readonly onPluginWaits?: ((pluginId: string) => void) | undefined;
  /** One that ran doesn't run any more: it was unloaded, blocked or removed. */
  readonly onPluginEnded?: ((pluginId: string) => void) | undefined;
  /** One that was shown as being loaded has come up or has been turned away. */
  readonly onPluginSettled?: ((pluginId: string) => void) | undefined;
  readonly onHotReloaded?: ((changedPluginIds: readonly string[], statuses: readonly PluginRuntimeStatus[]) => void) | undefined;
}

export interface PluginRuntimeHostOptions {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly workspaceRoot?: string | undefined;
  /** Optional live workspace root resolver (preferred over static `workspaceRoot` so project switches stay in sync). */
  readonly getWorkspaceRoot?: (() => string) | undefined;
  /** Optional per-session workspace root resolver used when plugin tools, commands, hooks, or panels supply a `sessionId`. */
  readonly resolveSessionWorkspaceRoot?: ((sessionId: string) => string | undefined) | undefined;
  readonly allowThirdPartyPlugins?: boolean | undefined;
  readonly allowUnverifiedTrusted?: boolean | undefined;
  /** Optional managed-policy allowlist of permitted plugin/bundle IDs (refuses all unlisted IDs when configured). */
  readonly allowedPlugins?: readonly string[] | undefined;
  /** Require OS sandbox containment fail-closed for plugin `api.exec` and plugin/hook-pack command hooks. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly memoryBytes?: number | undefined;
  /** Execute QuickJS-WASM plugins in dedicated Bun Worker threads (default `true`). */
  readonly useWorker?: boolean | undefined;
  /** Opt-in live file-watch hot reload for local dev plugins (default `false`). */
  readonly watchDevPlugins?: boolean | undefined;
  /** Debounce interval in milliseconds for opt-in dev plugin hot reload (default `250`). */
  readonly devHotReloadDebounceMs?: number | undefined;
  /** Active GoodVibes runtime semver used to enforce manifest `minRuntimeVersion` (defaults to package version). */
  readonly runtimeVersion?: string | undefined;
  readonly callbacks: PluginRuntimeHostCallbacks;
}

export type PluginRuntimeState = 'loading' | 'active' | 'quarantined' | 'error' | 'disabled';

export interface PluginRuntimeStatus {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly kind?: BundleKind | undefined;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly state: PluginRuntimeState;
  /** Why it is not active. Of an active one, why the newer version isn't it, and what of its hooks doesn't work. */
  readonly reason?: string | undefined;
  /** What of the hooks of an active one doesn't work. */
  readonly hookTrouble?: string | undefined;
  /** The version that is installed did not start, and this one, which ran before, goes on running. */
  readonly olderRuns?: boolean | undefined;
  readonly tools: readonly string[];
  readonly commands: readonly string[];
  readonly hooks: readonly string[];
  readonly providers?: readonly string[] | undefined;
  readonly virtualModels?: readonly string[] | undefined;
  readonly gatewayMethods?: readonly string[] | undefined;
  readonly channels?: readonly string[] | undefined;
  readonly panels?: readonly string[] | undefined;
  readonly events?: readonly string[] | undefined;
}

export interface PluginUnloadState {
  /** It is there for nobody any more. It may still save what it wants to keep. */
  unloaded: boolean;
  /** It ends because it lost its rights: only its own storage is left to it. */
  hasNoFiles?: boolean | undefined;
}

/** What a plugin is started with, besides its files. */
export interface PluginStart {
  readonly manifest: BundleManifestV1;
  readonly allowedDomains: readonly string[] | undefined;
  readonly tier: PluginTrustTier;
  readonly granted: BundleCapabilities;
  readonly installDir: string;
  readonly entryFile: string;
  readonly fingerprint: string;
}

export interface ActivePluginRecord {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly start: PluginStart;
  /** The newer version that did not start, while this one goes on running. */
  newer?: { readonly fingerprint: string; readonly why: string } | undefined;
  readonly guard: BundleCapabilityGuard;
  readonly instance: SandboxedPluginInstance;
  readonly unloadState: PluginUnloadState;
  readonly events: EventsForPlugin;
  readonly tools: readonly PluginRuntimeToolRegistration[];
  readonly commands: readonly PluginRuntimeCommandRegistration[];
  readonly hooks: readonly PluginRuntimeHookRegistration[];
  readonly providers: readonly PluginRuntimeProviderRegistration[];
  readonly virtualModels: readonly PluginRuntimeVirtualModelRegistration[];
  readonly gatewayMethods: readonly PluginRuntimeGatewayMethodRegistration[];
  readonly channels: readonly PluginRuntimeChannelRegistration[];
  readonly panels: readonly PluginRuntimePanelRegistration[];
  readonly eventSubscriptions: PluginRuntimeEventSubscription[];
}
