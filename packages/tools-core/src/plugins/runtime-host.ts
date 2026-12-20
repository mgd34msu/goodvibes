import { AsyncLocalStorage } from 'node:async_hooks';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { RISK_CLASSES, type RiskClass } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  hasNetworkIsolationBackend,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafePublicDestination,
  runContained,
  writeFileAtomic,
} from '@goodvibes/sandbox';
import type { JsonSchemaObject } from '../json-schema.ts';
import {
  BundleActivationLoader,
  isBundlePrivilegeDowngraded,
  isPluginHookStage,
  matchesHookPackPredicate,
  matchesPluginHookPattern,
  PLUGIN_HOOK_STAGES,
  type ActivatedHookPackBundle,
  type ActivatedPolicyPackBundle,
  type ActivatedSkillBundle,
  type BundleActivationCallbacks,
  type BundleRuntimeStatusEntry,
  type PluginHookStage,
} from './bundle-activation.ts';
import {
  createBundleCapabilityGuard,
  listInstalledBundles,
  planBundleActivation,
  validateBundleManifest,
  type BundleCapabilityGuard,
  type BundleKind,
  type BundleManifestV1,
  type InstalledBundleReceipt,
} from './bundles.ts';
import {
  ALLOWED_PLUGIN_EXTENSIONS,
  assertPluginAllowedDomain,
  assertPluginAllowedPath,
  DEFAULT_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  DEFAULT_PLUGIN_HOST_FETCH_TIMEOUT_MS,
  isPluginEventEmissionAllowed,
  isPluginEventSubscriptionAllowed,
  loadLimitedPluginInSandbox,
  MAX_LIMITED_PLUGIN_FILE_BYTES,
  MAX_PLUGIN_HOST_EXEC_BYTES,
  MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FETCH_BYTES,
  MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS,
  MAX_PLUGIN_HOST_FS_BYTES,
  normalizePluginCommandName,
  PLUGIN_COMMAND_NAME_RE,
  PLUGIN_TOOL_NAME_RE,
  validatePluginChannelWebhookPath,
  validatePluginProviderRegistration,
  validatePluginVirtualModelRegistration,
  type BridgedPluginChannel,
  type BridgedPluginCommand,
  type BridgedPluginGatewayMethod,
  type BridgedPluginHook,
  type BridgedPluginHookAction,
  type BridgedPluginHookType,
  type BridgedPluginPanel,
  type BridgedPluginProvider,
  type BridgedPluginTool,
  type BridgedPluginVirtualModel,
  type PluginHostExecOptions,
  type PluginHostExecResult,
  type PluginHostFetchInit,
  type PluginHostFetchResponse,
  type PluginPanelRenderedOutput,
  type PluginStructuredPanelContent,
  type SandboxedPluginInstance,
} from './sandbox-worker.ts';
import {
  capturePluginDirectorySnapshot,
  MAX_MANIFEST_BYTES,
  PluginTierRefusalError,
  PluginTrustStore,
  validatePluginManifest,
  type CapturedPluginDirectorySnapshot,
  type PluginTrustTier,
} from './trust.ts';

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

/**
 * Live Sandboxed Plugin Runtime Host.
 *
 * Composes `listInstalledBundles`, `PluginTrustStore`, `computePluginDirectorySnapshot`,
 * `planBundleActivation`, `createBundleCapabilityGuard`, `loadLimitedPluginInSandbox`,
 * and `BundleActivationLoader` to run installed third-party plugins strictly inside
 * isolated QuickJS-WASM sandboxes and activate verified `skill`, `hook-pack`, and
 * `policy-pack` bundles with fail-closed tamper detection, managed-policy kill switch,
 * capability enforcement on every invocation, full 10-surface PluginAPI bridging,
 * immediate VM disposal on unload, and atomic hot reload.
 */

export const MAX_PLUGIN_EVENT_DEPTH = 8;
export const MAX_PLUGIN_EVENT_PENDING = 128;
export const MAX_PLUGIN_EVENTS_PER_WINDOW = 64;
export const PLUGIN_EVENT_WINDOW_MS = 1_000;

const RISK_CLASS_SET = new Set<string>(RISK_CLASSES);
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
      return n;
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

export interface PluginRuntimeToolRegistration {
  readonly pluginId: string;
  readonly name: string;
  readonly description: string;
  readonly riskClass: RiskClass;
  readonly schema: Record<string, unknown>;
  readonly inputSchema: JsonSchemaObject;
  readonly zodSchema: z.ZodTypeAny;
  execute(args: Record<string, unknown>): Promise<unknown>;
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
}

export interface PluginHookCommandRequest {
  readonly bundleId: string;
  readonly hookId: string;
  readonly stage: PluginHookStage;
  readonly command: string;
  readonly cwd: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
  readonly requireOsContainment?: boolean | undefined;
}

export interface PluginHookCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean | undefined;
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
  handleWebhook(body: string, headers: Record<string, string>): Promise<unknown>;
  send?(message: unknown): Promise<unknown>;
}

export interface PluginRuntimePanelRegistration {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly hasActions?: boolean | undefined;
  render(width: number, height: number): Promise<string>;
  renderStructured?(width: number, height: number): Promise<PluginPanelRenderedOutput>;
  onAction?: ((actionId: string, payload?: unknown) => Promise<unknown>) | undefined;
}

export interface PluginPanelRenderResult {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly content: string;
  readonly structured?: PluginStructuredPanelContent | undefined;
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

export type PluginRuntimeUiPromptRequest =
  | { readonly pluginId: string; readonly kind: 'select'; readonly prompt: string; readonly choices: readonly string[] }
  | { readonly pluginId: string; readonly kind: 'confirm'; readonly prompt: string }
  | { readonly pluginId: string; readonly kind: 'input'; readonly prompt: string };

export interface PluginRuntimeHostCallbacks extends BundleActivationCallbacks {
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
  readonly uiPrompt?: ((request: PluginRuntimeUiPromptRequest) => Promise<string | boolean | undefined> | string | boolean | undefined) | undefined;
  readonly runHookCommand?: ((request: PluginHookCommandRequest) => Promise<PluginHookCommandResult> | PluginHookCommandResult) | undefined;
  readonly checkNeverRun?: ((command: string, cwd?: string) => { readonly blocked: boolean; readonly reason?: string | undefined } | string | undefined) | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly log?: ((pluginId: string, level: string, message: string) => void) | undefined;
  readonly getConfig?: ((pluginId: string, key: string) => unknown) | undefined;
  readonly onPluginUnloaded?: ((pluginId: string, reason?: string) => void) | undefined;
  readonly hostFsRead?: ((pluginId: string, relPath: string) => Promise<string> | string) | undefined;
  readonly hostFsWrite?: ((pluginId: string, relPath: string, content: string) => Promise<void> | void) | undefined;
  readonly hostFsListDir?: ((pluginId: string, relPath?: string) => Promise<readonly string[]> | readonly string[]) | undefined;
  readonly hostFsExists?: ((pluginId: string, relPath: string) => Promise<boolean> | boolean) | undefined;
  readonly hostFetch?: ((pluginId: string, url: string, init?: PluginHostFetchInit) => Promise<PluginHostFetchResponse>) | undefined;
  readonly hostExec?: ((pluginId: string, command: string, args?: readonly string[], opts?: PluginHostExecOptions) => Promise<PluginHostExecResult>) | undefined;
}

export interface PluginRuntimeHostOptions {
  readonly ecosystemDir: string;
  readonly trustStorePath: string;
  readonly workspaceRoot?: string | undefined;
  /** Optional live workspace root resolver (preferred over static `workspaceRoot` so project switches stay in sync). */
  readonly getWorkspaceRoot?: (() => string) | undefined;
  readonly allowThirdPartyPlugins?: boolean | undefined;
  readonly allowUnverifiedTrusted?: boolean | undefined;
  /** Require OS sandbox containment fail-closed for plugin `api.exec` and plugin/hook-pack command hooks. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly timeoutMs?: number | undefined;
  /** Outer idle-wait timeout ceiling for interactive `api.ui.select/confirm/input` prompts (default `MAX_UI_PROMPT_WAIT_MS` = 65_000ms). */
  readonly uiPromptWaitTimeoutMs?: number | undefined;
  readonly memoryBytes?: number | undefined;
  readonly callbacks: PluginRuntimeHostCallbacks;
}

export type PluginRuntimeState = 'active' | 'quarantined' | 'error' | 'disabled';

export interface PluginRuntimeStatus {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string | undefined;
  readonly kind?: BundleKind | undefined;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly state: PluginRuntimeState;
  readonly reason?: string | undefined;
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

interface ActivePluginRecord {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly fingerprint: string;
  readonly guard: BundleCapabilityGuard;
  readonly instance: SandboxedPluginInstance;
  readonly unloadState: { unloaded: boolean };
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

const DEFAULT_ENTRY_CANDIDATES = ['index.js', 'index.ts', 'index.mjs', 'index.cjs'] as const;

const PLUGIN_DENIED_DOTFILE_SEGMENTS = new Set([
  '.goodvibes',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.git',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
]);

const PLUGIN_ALLOWED_ENV_TEMPLATES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

const ALLOWED_PLUGIN_FETCH_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const CROSS_ORIGIN_SAFE_FETCH_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'user-agent',
]);

const FORBIDDEN_PLUGIN_FETCH_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);

function sanitizePluginFetchHeaders(headers?: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {
    'user-agent': 'GoodVibes-Plugin/4.0',
  };
  if (!headers) return out;
  for (const [k, v] of Object.entries(headers)) {
    const trimmedKey = k.trim();
    const lowerKey = trimmedKey.toLowerCase();
    if (!trimmedKey || FORBIDDEN_PLUGIN_FETCH_HEADERS.has(lowerKey)) continue;
    if (/[\r\n\0]/.test(trimmedKey) || /[\r\n\0]/.test(v)) continue;
    for (const existingKey of Object.keys(out)) {
      if (existingKey.toLowerCase() === lowerKey) {
        delete out[existingKey];
      }
    }
    out[trimmedKey] = v;
  }
  return out;
}

const MAX_PLUGIN_LIST_DIR_ENTRIES = 2_000;

/**
 * Reserved lifecycle, routing, and security envelope keys that plugin-returned
 * `updatedInput` MUST NEVER inject or overwrite on hook payloads.
 */
const RESERVED_HOOK_UPDATED_INPUT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'stage',
  'toolName',
  'sessionId',
  'turnId',
  'callId',
  'runId',
  'requestId',
  'workspaceRoot',
  'projectPath',
  'projectId',
  'principal',
  'principalId',
  'caller',
  'actor',
  'scopes',
  'role',
  'isAdmin',
  'isPeer',
  'isNonOwner',
  'effectClass',
  'riskClass',
  'eventPath',
  'source',
  'pluginId',
  'bundleId',
  'hookId',
  'rawInput',
]);

function sanitizeHookUpdatedInput(raw: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (RESERVED_HOOK_UPDATED_INPUT_KEYS.has(key)) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

function isSensitivePluginDotSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (PLUGIN_DENIED_DOTFILE_SEGMENTS.has(lower)) return true;
  if (lower === '.env' || (lower.startsWith('.env.') && !PLUGIN_ALLOWED_ENV_TEMPLATES.has(lower))) {
    return true;
  }
  return false;
}

function resolvePluginWorkspacePath(
  workspaceRoot: string,
  relPath: string,
  allowRoot = false,
  opts?: {
    readonly rejectSymlinks?: boolean | undefined;
    readonly allowedPaths?: readonly string[] | undefined;
    readonly pluginId?: string | undefined;
    readonly trustTier?: PluginTrustTier | undefined;
    readonly capability?: 'filesystem.read' | 'filesystem.write' | undefined;
  },
): string {
  if (relPath.includes('\0')) {
    throw new Error('Plugin path must not contain NUL bytes.');
  }
  const trimmed = relPath.trim();
  if (!allowRoot && (!trimmed || trimmed === '.')) {
    throw new Error('Plugin path must reference a file or subdirectory inside the workspace.');
  }
  const safeRoot = assertSafeWorkspaceDir(workspaceRoot, 'plugin workspace root');
  const canonicalRoot = realpathSync(safeRoot);
  const candidate = trimmed === '' || trimmed === '.' ? canonicalRoot : trimmed;

  // Walk raw lexical components from canonicalRoot BEFORE `..` collapse when `rejectSymlinks` is enabled
  // so symlink components (intermediate or leaf) are always detected before `assertWithinWorkspace` dereferences them.
  const normalizedRaw = trimmed.replaceAll('\\', '/');
  const safeRootNorm = safeRoot.replaceAll('\\', '/').replace(/\/+$/, '');
  const canonRootNorm = canonicalRoot.replaceAll('\\', '/').replace(/\/+$/, '');
  let rawRel: string;
  if (trimmed === '' || trimmed === '.') {
    rawRel = '';
  } else if (isAbsolute(trimmed)) {
    if (normalizedRaw === safeRootNorm || normalizedRaw === canonRootNorm) {
      rawRel = '';
    } else if (normalizedRaw.startsWith(`${safeRootNorm}/`)) {
      rawRel = normalizedRaw.slice(safeRootNorm.length + 1);
    } else if (normalizedRaw.startsWith(`${canonRootNorm}/`)) {
      rawRel = normalizedRaw.slice(canonRootNorm.length + 1);
    } else {
      // Outside workspace or reaches workspace via external symlink prefix
      assertWithinWorkspace(canonicalRoot, candidate);
      throw new Error(`Refused plugin access through symlink path "${relPath}".`);
    }
  } else {
    rawRel = normalizedRaw;
  }

  let walkedCur = canonicalRoot;
  if (opts?.rejectSymlinks) {
    const rawParts = rawRel.split('/').filter((s) => s.length > 0);
    let seenMissing = false;
    for (let i = 0; i < rawParts.length; i += 1) {
      const part = rawParts[i]!;
      if (part === '.') continue;
      if (part === '..') {
        if (seenMissing) {
          throw new Error(`Refused plugin write traversing ".." across missing component in "${relPath}".`);
        }
        const parent = dirname(walkedCur);
        const backRel = relative(canonicalRoot, parent);
        if (backRel === '..' || backRel.startsWith(`..${sep}`) || backRel.startsWith('../') || isAbsolute(backRel)) {
          assertWithinWorkspace(canonicalRoot, candidate);
          throw new Error(`Plugin path "${relPath}" escapes workspace root.`);
        }
        walkedCur = parent;
        continue;
      }
      if (isSensitivePluginDotSegment(part)) {
        throw new Error(`Refused plugin access to sensitive path segment "${part}".`);
      }
      walkedCur = join(walkedCur, part);
      if (seenMissing) continue;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(walkedCur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          seenMissing = true;
          continue;
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new Error(`Refused plugin write through symlink "${relPath}".`);
      }
      if (i < rawParts.length - 1 && !st.isDirectory()) {
        throw new Error(`Plugin path "${relPath}" has a non-directory parent component.`);
      }
    }
  }

  const resolvedFull = assertWithinWorkspace(canonicalRoot, candidate);
  if (opts?.rejectSymlinks && resolve(resolvedFull) !== resolve(walkedCur)) {
    throw new Error(`Refused plugin write through symlink "${relPath}".`);
  }
  const relFromRoot = relative(canonicalRoot, resolvedFull);
  if (!allowRoot && relFromRoot === '') {
    throw new Error('Plugin file path must not target the workspace root directory itself.');
  }
  const lexicalTarget = isAbsolute(candidate) ? resolve(candidate) : resolve(canonicalRoot, candidate);
  const lexicalRel = relative(canonicalRoot, lexicalTarget);
  for (const relCheck of [relFromRoot, lexicalRel]) {
    if (!relCheck) continue;
    const segments = relCheck.split(sep).filter(Boolean);
    for (const seg of segments) {
      if (isSensitivePluginDotSegment(seg)) {
        throw new Error(`Refused plugin access to sensitive path segment "${seg}".`);
      }
    }
  }
  if (opts?.allowedPaths && opts.allowedPaths.length > 0 && opts.pluginId && opts.trustTier) {
    const cap = opts.capability ?? 'filesystem.read';
    assertPluginAllowedPath(opts.pluginId, lexicalRel.replaceAll('\\', '/') || '.', opts.allowedPaths, opts.trustTier, cap);
    assertPluginAllowedPath(opts.pluginId, relFromRoot.replaceAll('\\', '/') || '.', opts.allowedPaths, opts.trustTier, cap);
  }
  return resolvedFull;
}

function stripCrossOriginFetchHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (CROSS_ORIGIN_SAFE_FETCH_HEADERS.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

function redactStructuredPanelContent(
  structured: PluginStructuredPanelContent,
  secretValues?: readonly string[],
): PluginStructuredPanelContent {
  return {
    ...(structured.title !== undefined ? { title: redactLocalText(structured.title, secretValues) } : {}),
    ...(structured.text !== undefined ? { text: redactLocalText(structured.text, secretValues) } : {}),
    ...(structured.sections !== undefined
      ? {
          sections: structured.sections.map((sec) => ({
            ...(sec.heading !== undefined ? { heading: redactLocalText(sec.heading, secretValues) } : {}),
            body: redactLocalText(sec.body, secretValues),
          })),
        }
      : {}),
    ...(structured.actions !== undefined
      ? {
          actions: structured.actions.map((act) => ({
            id: act.id,
            label: redactLocalText(act.label, secretValues),
            ...(act.style !== undefined ? { style: act.style } : {}),
          })),
        }
      : {}),
  };
}

function escapesDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return !rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function isSafeRelativeEntry(entry: string): boolean {
  const norm = entry.trim().replaceAll('\\', '/');
  if (!norm || norm.startsWith('/') || norm.includes('\0')) return false;
  const segs = norm.split('/');
  return !segs.some((seg) => !seg || seg === '..' || seg === 'node_modules' || seg.toLowerCase() === '.git');
}

function resolveConfinedInstallDir(ecosystemDir: string, rawInstallDir: string): string | undefined {
  const bundlesRoot = resolve(ecosystemDir, 'bundles');
  if (!existsSync(bundlesRoot)) return undefined;
  let bundlesRootReal: string;
  try {
    const rootStat = lstatSync(bundlesRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined;
    bundlesRootReal = realpathSync(bundlesRoot);
  } catch {
    return undefined;
  }

  const candidate = resolve(rawInstallDir);
  if (escapesDir(bundlesRoot, candidate)) return undefined;
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
    const candidateReal = realpathSync(candidate);
    if (escapesDir(bundlesRootReal, candidateReal)) return undefined;
    return candidateReal;
  } catch {
    return undefined;
  }
}

const MAX_PLUGIN_REGISTRATIONS_PER_SURFACE = 64;
const MAX_PLUGIN_EVENT_SUBSCRIPTIONS = 128;
const MAX_PLUGIN_EVENT_NAME_CHARS = 128;
const MAX_PLUGIN_DESCRIPTION_CHARS = 2_048;
const MAX_PLUGIN_PANEL_ID_CHARS = 128;
const MAX_PLUGIN_PANEL_TITLE_CHARS = 256;
const MAX_PLUGIN_SELECTOR_ID_CHARS = 128;

function isInvalidSelectorIdentifier(value: string): boolean {
  return (
    value.length === 0
    || value.length > MAX_PLUGIN_SELECTOR_ID_CHARS
    || /[\s:/\x00-\x1f\x7f]/.test(value)
  );
}

function readBundleManifestFromSnapshot(
  snapshot: CapturedPluginDirectorySnapshot,
): { readonly ok: true; readonly manifest: BundleManifestV1; readonly raw: Record<string, unknown> } | { readonly ok: false; readonly reason: string } {
  const bytes = snapshot.fileContents['goodvibes-bundle.json'];
  if (!bytes) {
    if (Object.hasOwn(snapshot.files, 'goodvibes-bundle.json')) {
      return { ok: false, reason: `goodvibes-bundle.json exceeds ${MAX_MANIFEST_BYTES} byte limit.` };
    }
    return { ok: false, reason: 'Missing goodvibes-bundle.json in installed bundle directory.' };
  }
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    return { ok: false, reason: `goodvibes-bundle.json exceeds ${MAX_MANIFEST_BYTES} byte limit.` };
  }
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    const validated = validateBundleManifest(parsed);
    if (!validated.ok) {
      return { ok: false, reason: `Invalid bundle manifest: ${validated.errors.join('; ')}` };
    }
    return { ok: true, manifest: validated.manifest, raw: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, reason: `Failed to parse goodvibes-bundle.json: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function resolvePluginEntryFileFromSnapshot(
  snapshot: CapturedPluginDirectorySnapshot,
  rawBundleManifest: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly entry: string } | { readonly ok: false; readonly reason: string } {
  // 1. Optional manifest.json `main` takes precedence when valid
  const manifestBytes = snapshot.fileContents['manifest.json'];
  if (manifestBytes !== undefined || snapshot.manifestDigest !== undefined) {
    if (!manifestBytes || manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
      return { ok: false, reason: `manifest.json exceeds ${MAX_MANIFEST_BYTES} byte limit.` };
    }
    try {
      const parsed = JSON.parse(manifestBytes.toString('utf8')) as unknown;
      const validated = validatePluginManifest(parsed);
      if (!validated.ok) {
        return { ok: false, reason: `Invalid plugin manifest.json: ${validated.errors.join('; ')}` };
      }
      if (validated.manifest.main) {
        if (!isSafeRelativeEntry(validated.manifest.main)) {
          return { ok: false, reason: `Unsafe plugin main path "${validated.manifest.main}".` };
        }
        return { ok: true, entry: posix.normalize(validated.manifest.main.replaceAll('\\', '/')).replace(/^\.\//, '') };
      }
    } catch (err) {
      return { ok: false, reason: `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // 2. Optional `entry` or `main` field inside goodvibes-bundle.json
  const rawEntry =
    typeof rawBundleManifest['entry'] === 'string'
      ? rawBundleManifest['entry'].trim()
      : typeof rawBundleManifest['main'] === 'string'
        ? rawBundleManifest['main'].trim()
        : undefined;
  if (rawEntry !== undefined && rawEntry.length > 0) {
    if (!isSafeRelativeEntry(rawEntry)) {
      return { ok: false, reason: `Unsafe bundle entry path "${rawEntry}".` };
    }
    return { ok: true, entry: posix.normalize(rawEntry.replaceAll('\\', '/')).replace(/^\.\//, '') };
  }

  // 3. Default entrypoint candidates present in the verified snapshot
  for (const cand of DEFAULT_ENTRY_CANDIDATES) {
    if (Object.hasOwn(snapshot.files, cand)) {
      return { ok: true, entry: cand };
    }
  }
  return { ok: true, entry: 'index.js' };
}

function buildActivePluginStatus(record: ActivePluginRecord, override?: { readonly state: PluginRuntimeState; readonly reason?: string }): PluginRuntimeStatus {
  return {
    id: record.id,
    name: record.id,
    displayName: record.displayName,
    kind: 'plugin',
    version: record.version,
    trustTier: record.trustTier,
    state: override?.state ?? 'active',
    ...(override?.reason !== undefined ? { reason: override.reason } : {}),
    tools: record.tools.map((t) => t.name),
    commands: record.commands.map((c) => c.name),
    hooks: record.hooks.map((h) => h.pattern),
    providers: record.providers.map((p) => p.name),
    virtualModels: record.virtualModels.map((m) => m.id),
    gatewayMethods: record.gatewayMethods.map((g) => g.id),
    channels: record.channels.map((ch) => ch.id),
    panels: record.panels.map((p) => p.id),
    events: record.eventSubscriptions.map((e) => e.eventName),
  };
}

function buildInactivePluginStatus(params: {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly state: PluginRuntimeState;
  readonly reason?: string | undefined;
}): PluginRuntimeStatus {
  return {
    id: params.id,
    name: params.id,
    displayName: params.displayName,
    kind: 'plugin',
    version: params.version,
    trustTier: params.trustTier,
    state: params.state,
    ...(params.reason !== undefined ? { reason: params.reason } : {}),
    tools: [],
    commands: [],
    hooks: [],
    providers: [],
    virtualModels: [],
    gatewayMethods: [],
    channels: [],
    panels: [],
    events: [],
  };
}

function mapBundleStatusToPluginStatus(entry: BundleRuntimeStatusEntry): PluginRuntimeStatus {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
    kind: entry.kind,
    version: entry.version,
    trustTier: entry.trustTier,
    state: entry.state,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    tools: [],
    commands: [],
    hooks: entry.hooks,
  };
}

const SHELL_WRAPPER_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const PYTHON_WRAPPER_RE = /^python(?:\d+(?:\.\d+)*)?$/;
const JS_RUNTIME_WRAPPER_NAMES = new Set(['node', 'bun']);

function quotePosixShellArg(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function formatArgvForPolicyCheck(argv: readonly string[]): string {
  return argv.map(quotePosixShellArg).join(' ');
}

function extractEmbeddedWrapperScripts(argv: readonly string[]): readonly string[] {
  if (argv.length < 2) return [];
  let cmdIdx = 0;
  while (cmdIdx < argv.length) {
    const raw = argv[cmdIdx] ?? '';
    const base = basename(raw).toLowerCase();
    if (base !== 'env') break;
    cmdIdx += 1;
    while (cmdIdx < argv.length) {
      const tok = argv[cmdIdx] ?? '';
      if (tok === '--') {
        cmdIdx += 1;
        break;
      }
      if (tok === '-u' || tok === '-C' || tok === '--unset' || tok === '--chdir') {
        cmdIdx += 2;
        continue;
      }
      if (tok.startsWith('-') || tok.includes('=')) {
        cmdIdx += 1;
        continue;
      }
      break;
    }
  }
  const command = argv[cmdIdx];
  if (!command) return [];
  const baseCmd = basename(command).toLowerCase();
  const rest = argv.slice(cmdIdx + 1);
  const extracted: string[] = [];

  if (SHELL_WRAPPER_NAMES.has(baseCmd)) {
    let sawDashC = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (sawDashC) {
        if (arg === '--' && i + 1 < rest.length) {
          extracted.push(rest[i + 1]!);
        } else {
          extracted.push(arg);
        }
        break;
      }
      if (arg === '--') break;
      if (arg === '-o' || arg === '+o' || arg === '--rcfile' || arg === '--init-file') {
        i += 1;
        continue;
      }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
        sawDashC = true;
        continue;
      }
      if (!arg.startsWith('-') && !arg.startsWith('+')) {
        break;
      }
    }
    return extracted;
  }

  if (PYTHON_WRAPPER_RE.test(baseCmd)) {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--') break;
      if (arg === '-c') {
        const next = rest[i + 1];
        if (next !== undefined) extracted.push(next);
        break;
      }
      if (arg.startsWith('-c') && arg.length > 2) {
        extracted.push(arg.slice(2));
        break;
      }
      if (!arg.startsWith('-')) break;
    }
    return extracted;
  }

  if (JS_RUNTIME_WRAPPER_NAMES.has(baseCmd)) {
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!;
      if (arg === '--') break;
      if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
        const next = rest[i + 1];
        if (next !== undefined) extracted.push(next);
        break;
      }
      if (arg.startsWith('--eval=')) {
        extracted.push(arg.slice('--eval='.length));
        break;
      }
      if (arg.startsWith('--print=')) {
        extracted.push(arg.slice('--print='.length));
        break;
      }
      if (!arg.startsWith('-')) break;
    }
    return extracted;
  }

  return extracted;
}

export class PluginRuntimeHost {
  private readonly ecosystemDir: string;
  private readonly trustStorePath: string;
  private readonly workspaceRoot?: string | undefined;
  private readonly getWorkspaceRootFn?: (() => string) | undefined;
  private readonly allowThirdPartyPlugins: boolean;
  private readonly allowUnverifiedTrusted: boolean;
  private readonly requireOsContainmentOption?: boolean | (() => boolean) | undefined;
  private readonly timeoutMs?: number | undefined;
  private readonly uiPromptWaitTimeoutMs?: number | undefined;
  private readonly memoryBytes?: number | undefined;
  private readonly callbacks: PluginRuntimeHostCallbacks;
  private readonly bundleLoader: BundleActivationLoader;

  private readonly activePlugins = new Map<string, ActivePluginRecord>();
  private readonly statuses = new Map<string, PluginRuntimeStatus>();
  private readonly hostEventListeners = new Map<string, Set<PluginHostEventListener>>();
  private readonly pluginEventWindows = new Map<string, { count: number; windowStartMs: number }>();
  private readonly activeEventReservationsByPlugin = new Map<string, Set<() => void>>();
  private readonly eventDepthStore = new AsyncLocalStorage<number>();
  private pendingEventCount = 0;
  private disposed = false;
  private pendingOp: Promise<void> = Promise.resolve();

  constructor(options: PluginRuntimeHostOptions) {
    this.ecosystemDir = options.ecosystemDir;
    this.trustStorePath = options.trustStorePath;
    this.workspaceRoot = options.workspaceRoot;
    this.getWorkspaceRootFn = options.getWorkspaceRoot;
    this.allowThirdPartyPlugins = options.allowThirdPartyPlugins !== false;
    this.allowUnverifiedTrusted = options.allowUnverifiedTrusted === true;
    this.requireOsContainmentOption = options.requireOsContainment;
    this.timeoutMs = options.timeoutMs;
    this.uiPromptWaitTimeoutMs = options.uiPromptWaitTimeoutMs;
    this.memoryBytes = options.memoryBytes;
    this.callbacks = options.callbacks;
    this.bundleLoader = new BundleActivationLoader({
      ecosystemDir: options.ecosystemDir,
      trustStorePath: options.trustStorePath,
      allowThirdPartyPlugins: this.allowThirdPartyPlugins,
      allowUnverifiedTrusted: this.allowUnverifiedTrusted,
      callbacks: options.callbacks,
    });
  }

  private isOsContainmentRequired(): boolean {
    if (typeof this.requireOsContainmentOption === 'function') {
      return Boolean(this.requireOsContainmentOption());
    }
    return this.requireOsContainmentOption === true;
  }

  private resolveRawWorkspaceRoot(): string {
    const live = this.getWorkspaceRootFn?.();
    if (typeof live === 'string' && live.trim().length > 0) {
      return live.trim();
    }
    return this.workspaceRoot ?? process.cwd();
  }

  private getEffectiveWorkspaceRoot(): string {
    return assertSafeWorkspaceDir(this.resolveRawWorkspaceRoot(), 'plugin workspace root');
  }

  private checkHostExecNeverRun(pluginId: string, argv: readonly string[], cwd: string): void {
    const checker = this.callbacks.checkNeverRun;
    if (!checker) return;
    const inspect = (candidate: string): void => {
      if (!candidate.trim()) return;
      const nrCheck = checker(candidate, cwd);
      const nrBlocked = typeof nrCheck === 'string' ? nrCheck.trim().length > 0 : Boolean(nrCheck?.blocked);
      if (nrBlocked) {
        const nrReason = typeof nrCheck === 'string'
          ? nrCheck.trim()
          : (nrCheck?.reason?.trim() || `Blocked plugin "${pluginId}" exec command by never-run policy.`);
        throw new Error(nrReason);
      }
    };
    inspect(formatArgvForPolicyCheck(argv));
    for (const embedded of extractEmbeddedWrapperScripts(argv)) {
      inspect(embedded);
    }
  }

  private defaultHostFsRead(relPath: string): string {
    const root = this.getEffectiveWorkspaceRoot();
    const safeFull = resolvePluginWorkspacePath(root, relPath, false);
    const fd = openSync(
      safeFull,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new Error(`Refused plugin read of non-regular file "${relPath}".`);
      }
      if (st.size > MAX_PLUGIN_HOST_FS_BYTES) {
        throw new Error(`File "${relPath}" exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte read limit.`);
      }
      const buf = Buffer.allocUnsafe(MAX_PLUGIN_HOST_FS_BYTES + 1);
      let total = 0;
      while (total < buf.byteLength) {
        const n = readSync(fd, buf, total, buf.byteLength - total, total);
        if (n <= 0) break;
        total += n;
        if (total > MAX_PLUGIN_HOST_FS_BYTES) {
          throw new Error(`File "${relPath}" exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte read limit.`);
        }
      }
      const rawText = buf.subarray(0, total).toString('utf8');
      return redactLocalText(rawText, this.callbacks.secretValuesProvider?.());
    } finally {
      closeSync(fd);
    }
  }

  private defaultHostFsWrite(relPath: string, content: string): void {
    const byteLen = Buffer.byteLength(content, 'utf8');
    if (byteLen > MAX_PLUGIN_HOST_FS_BYTES) {
      throw new Error(`Write content for "${relPath}" exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte limit.`);
    }
    const root = this.getEffectiveWorkspaceRoot();
    const safeFull = resolvePluginWorkspacePath(root, relPath, false, { rejectSymlinks: true });
    try {
      const existing = lstatSync(safeFull);
      if (existing.isSymbolicLink()) {
        throw new Error(`Refused plugin write through symlink "${relPath}".`);
      }
      if (existing.isDirectory()) {
        throw new Error(`Refused plugin write over directory "${relPath}".`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
    writeFileAtomic(safeFull, content, { mode: 0o644, ensurePrivateParent: false });
  }

  private defaultHostFsListDir(relPath?: string): readonly string[] {
    const root = this.getEffectiveWorkspaceRoot();
    const safeFull = resolvePluginWorkspacePath(root, relPath ?? '.', true);
    const st = lstatSync(safeFull);
    if (!st.isDirectory()) {
      throw new Error(`Path "${relPath ?? '.'}" is not a directory.`);
    }
    return readdirSync(safeFull)
      .filter((entry) => !isSensitivePluginDotSegment(entry))
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_PLUGIN_LIST_DIR_ENTRIES);
  }

  private defaultHostFsExists(relPath: string): boolean {
    const root = this.getEffectiveWorkspaceRoot();
    const safeFull = resolvePluginWorkspacePath(root, relPath, false);
    return existsSync(safeFull);
  }

  private async defaultHostFetch(
    pluginId: string,
    url: string,
    init?: PluginHostFetchInit,
  ): Promise<PluginHostFetchResponse> {
    let method = (init?.method ?? 'GET').trim().toUpperCase();
    if (!ALLOWED_PLUGIN_FETCH_METHODS.has(method)) {
      throw new Error(`Unsupported plugin fetch HTTP method "${method}".`);
    }
    let body = init?.body;
    if (body !== undefined && Buffer.byteLength(body, 'utf8') > MAX_PLUGIN_HOST_FETCH_BYTES) {
      throw new Error(`Plugin fetch request body exceeds ${MAX_PLUGIN_HOST_FETCH_BYTES} byte limit.`);
    }
    const timeoutMs = Math.max(
      100,
      Math.min(MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS, init?.timeoutMs ?? DEFAULT_PLUGIN_HOST_FETCH_TIMEOUT_MS),
    );
    const signal = AbortSignal.timeout(timeoutMs);

    assertPluginAllowedDomain(pluginId, url, init?.allowedDomains);
    let current = await resolveSafePublicDestination(url);
    assertPluginAllowedDomain(pluginId, current.url.toString(), init?.allowedDomains);
    const initialOrigin = current.url.origin;
    const visited = new Set<string>([current.url.toString()]);
    let activeHeaders: Record<string, string> = sanitizePluginFetchHeaders(init?.headers);

    const extraSecrets = this.callbacks.secretValuesProvider?.();

    for (let hop = 0; hop <= 5; hop += 1) {
      const resp = await pinnedHttpRequestAnyAddress(current.url, current.addresses, {
        method,
        headers: activeHeaders,
        ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
        signal,
      });

      if (REDIRECT_STATUSES.has(resp.status)) {
        const location = resp.headers.get('location');
        await resp.body?.cancel().catch(() => {});
        if (!location) {
          const outHeaders: Record<string, string> = {};
          resp.headers.forEach((v, k) => {
            outHeaders[k] = redactLocalText(v, extraSecrets);
          });
          return { status: resp.status, ok: false, headers: outHeaders, text: '' };
        }
        const nextUrl = new URL(location, current.url).toString();
        assertPluginAllowedDomain(pluginId, nextUrl, init?.allowedDomains);
        const next = await resolveSafePublicDestination(nextUrl);
        assertPluginAllowedDomain(pluginId, next.url.toString(), init?.allowedDomains);
        const nextKey = next.url.toString();
        if (visited.has(nextKey)) {
          throw new Error(`Plugin fetch redirect loop detected at ${nextKey}`);
        }
        if (next.url.origin !== initialOrigin) {
          activeHeaders = stripCrossOriginFetchHeaders(activeHeaders);
        }
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && method === 'POST')) {
          method = 'GET';
          body = undefined;
          for (const k of Object.keys(activeHeaders)) {
            const lower = k.toLowerCase();
            if (lower === 'content-length' || lower === 'content-type' || lower === 'content-encoding' || lower === 'content-language') {
              delete activeHeaders[k];
            }
          }
        }
        visited.add(nextKey);
        current = next;
        continue;
      }

      const bodyRes = await readBoundedTextStream(resp, MAX_PLUGIN_HOST_FETCH_BYTES);
      const outHeaders: Record<string, string> = {};
      resp.headers.forEach((v, k) => {
        outHeaders[k] = redactLocalText(v, extraSecrets);
      });
      return {
        status: resp.status,
        ok: resp.ok,
        headers: outHeaders,
        text: redactLocalText(bodyRes.text, extraSecrets),
      };
    }
    throw new Error('Plugin fetch exceeded maximum redirect limit (5)');
  }

  private async defaultHostExec(
    pluginId: string,
    guard: BundleCapabilityGuard,
    command: string,
    args?: readonly string[],
    opts?: PluginHostExecOptions,
  ): Promise<PluginHostExecResult> {
    const root = this.getEffectiveWorkspaceRoot();
    const cwd = opts?.cwd
      ? resolvePluginWorkspacePath(root, opts.cwd, true)
      : root;
    const argv = [command, ...(args ?? [])];
    this.checkHostExecNeverRun(pluginId, argv, cwd);
    const timeoutMs = Math.max(
      100,
      Math.min(MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS, opts?.timeoutMs ?? DEFAULT_PLUGIN_HOST_EXEC_TIMEOUT_MS),
    );
    const canIsolateNet =
      !guard.allows('runtime', 'network.outbound')
      && hasNetworkIsolationBackend();
    const res = await runContained(argv, {
      cwd,
      workspaceRoot: root,
      timeoutMs,
      maxOutputBytes: MAX_PLUGIN_HOST_EXEC_BYTES,
      useBubblewrap: true,
      boundary: this.isOsContainmentRequired() ? 'required' : 'host-allowed',
      isolateNetwork: canIsolateNet,
    });
    const extraSecrets = this.callbacks.secretValuesProvider?.();
    return {
      exitCode: res.exitCode,
      stdout: redactLocalText(res.stdout, extraSecrets),
      stderr: redactLocalText(res.stderr, extraSecrets),
      timedOut: res.timedOut,
    };
  }

  private isLiveActive(active: ActivePluginRecord): boolean {
    return !active.unloadState.unloaded && !active.instance.disposed;
  }

  private handlePluginQuarantined(pluginId: string, unloadState: { unloaded: boolean }, reason: string): void {
    if (this.disposed) return;
    const active = this.activePlugins.get(pluginId);
    if (!active || active.unloadState !== unloadState) {
      unloadState.unloaded = true;
      try { this.callbacks.onPluginUnloaded?.(pluginId, reason); } catch { /* best-effort */ }
      return;
    }
    this.activePlugins.delete(pluginId);
    this.unregisterActiveSynchronously(active, reason);
    this.statuses.set(
      pluginId,
      buildInactivePluginStatus({
        id: active.id,
        displayName: active.displayName,
        version: active.version,
        trustTier: active.trustTier,
        state: 'quarantined',
        reason,
      }),
    );
  }

  /** Number of currently live QuickJS WASM plugin VMs. */
  get activeVmCount(): number {
    let count = 0;
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) count += 1;
    }
    return count;
  }

  /**
   * Load all eligible installed plugin and non-plugin bundles.
   */
  async loadAll(): Promise<readonly PluginRuntimeStatus[]> {
    return this.reload();
  }

  /**
   * Atomically reload installed plugin bundles and non-plugin bundles (`skill`, `hook-pack`, `policy-pack`):
   * - Unloads removed, revoked, or tampered bundles immediately.
   * - Loads new or changed trusted/limited plugins in fresh QuickJS sandboxes.
   * - Preserves prior working instances if a reloaded bundle fails to parse or evaluate.
   */
  async reload(): Promise<readonly PluginRuntimeStatus[]> {
    const run = this.pendingOp.then(() => this.performReload());
    this.pendingOp = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Immediately unload a plugin (or non-plugin bundle): calls `instance.dispose()` to terminate
   * and free the QuickJS WASM VM immediately, unregisters all 10 callback surfaces owned by the
   * plugin, removes it from active maps, and marks its status `'disabled'`.
   */
  async unloadPlugin(pluginId: string): Promise<boolean> {
    const run = this.pendingOp.then(() => this.performUnloadPlugin(pluginId));
    this.pendingOp = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Atomically unload ALL active plugins and non-plugin bundles behind `pendingOp` so
   * concurrent `reload()` / `loadAll()` calls complete before teardown and cannot race
   * or leave newly activated bundles running.
   */
  async unloadAll(): Promise<readonly string[]> {
    const run = this.pendingOp.then(async (): Promise<readonly string[]> => {
      if (this.disposed) return [];
      const unloaded: string[] = [];
      for (const activeId of [...this.activePlugins.keys()]) {
        if (this.disposed) break;
        const ok = await this.performUnloadPlugin(`plugin:${activeId}`);
        if (ok) unloaded.push(activeId);
      }
      if (!this.disposed) {
        const bundleIds = [
          ...this.bundleLoader.listSkillBundles().map((b) => `skill:${b.id}`),
          ...this.bundleLoader.listHookPackBundles().map((b) => `hook-pack:${b.id}`),
          ...this.bundleLoader.listPolicyPackBundles().map((b) => `policy-pack:${b.id}`),
        ];
        for (const qualified of bundleIds) {
          if (this.disposed) break;
          const ok = await this.bundleLoader.unloadBundle(qualified);
          if (ok) unloaded.push(qualified);
        }
      }
      return unloaded;
    });
    this.pendingOp = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Structured per-bundle runtime status sorted deterministically by name.
   */
  getStatus(): readonly PluginRuntimeStatus[] {
    const combined: PluginRuntimeStatus[] = [
      ...this.statuses.values(),
      ...this.bundleLoader.getStatuses().map(mapBundleStatusToPluginStatus),
    ];
    return combined.sort((a, b) => a.name.localeCompare(b.name));
  }

  listTools(): readonly PluginRuntimeToolRegistration[] {
    const out: PluginRuntimeToolRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.tools);
    }
    return out;
  }

  listCommands(): readonly PluginRuntimeCommandRegistration[] {
    const out: PluginRuntimeCommandRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.commands);
    }
    return out;
  }

  listHooks(): readonly PluginRuntimeHookRegistration[] {
    const out: PluginRuntimeHookRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.hooks);
    }
    return out;
  }

  listProviders(): readonly PluginRuntimeProviderRegistration[] {
    const out: PluginRuntimeProviderRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.providers);
    }
    return out;
  }

  listVirtualModels(): readonly PluginRuntimeVirtualModelRegistration[] {
    const out: PluginRuntimeVirtualModelRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.virtualModels);
    }
    return out;
  }

  listGatewayMethods(): readonly PluginRuntimeGatewayMethodRegistration[] {
    const out: PluginRuntimeGatewayMethodRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.gatewayMethods);
    }
    return out;
  }

  listChannelPlugins(): readonly PluginRuntimeChannelRegistration[] {
    const out: PluginRuntimeChannelRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.channels);
    }
    return out;
  }

  listPanels(): readonly PluginRuntimePanelRegistration[] {
    const out: PluginRuntimePanelRegistration[] = [];
    for (const active of this.activePlugins.values()) {
      if (this.isLiveActive(active)) out.push(...active.panels);
    }
    return out;
  }

  /**
   * Resolve a registered panel using strict selector precedence:
   * - Qualified selectors (`pluginId:panelId` containing `:`): match ONLY qualified `pluginId:panelId`
   *   (exact, then case-insensitive) — NEVER fall back to bare `panelId`.
   * - Bare selectors (no `:`): match bare `panelId` (exact, then case-insensitive).
   */
  private findRegisteredPanel(panelId: string): PluginRuntimePanelRegistration | undefined {
    const trimmed = panelId.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    if (trimmed.includes(':')) {
      for (const active of this.activePlugins.values()) {
        if (!this.isLiveActive(active)) continue;
        const match = active.panels.find((p) => `${p.pluginId}:${p.id}` === trimmed);
        if (match) return match;
      }
      for (const active of this.activePlugins.values()) {
        if (!this.isLiveActive(active)) continue;
        const match = active.panels.find((p) => `${p.pluginId}:${p.id}`.toLowerCase() === lower);
        if (match) return match;
      }
      return undefined;
    }
    for (const active of this.activePlugins.values()) {
      if (!this.isLiveActive(active)) continue;
      const match = active.panels.find((p) => p.id === trimmed);
      if (match) return match;
    }
    for (const active of this.activePlugins.values()) {
      if (!this.isLiveActive(active)) continue;
      const match = active.panels.find((p) => p.id.toLowerCase() === lower);
      if (match) return match;
    }
    return undefined;
  }

  /**
   * Render a registered plugin panel (returning both backward-compatible plain text `content`
   * and optional `structured` sections/actions), redacting vault secrets.
   */
  async renderPanel(
    panelId: string,
    width = 80,
    height = 24,
  ): Promise<PluginPanelRenderResult> {
    if (this.disposed) {
      throw new Error('PluginRuntimeHost has been disposed.');
    }
    const found = this.findRegisteredPanel(panelId);
    if (!found) {
      throw new Error(`Unknown plugin panel "${panelId}".`);
    }
    const safeW = Math.max(10, Math.min(400, Math.floor(Number.isFinite(width) ? width : 80)));
    const safeH = Math.max(4, Math.min(200, Math.floor(Number.isFinite(height) ? height : 24)));
    const extraSecrets = this.callbacks.secretValuesProvider?.();
    const rawRendered: PluginPanelRenderedOutput = found.renderStructured
      ? await found.renderStructured(safeW, safeH)
      : { content: await found.render(safeW, safeH) };
    const safeStructured = rawRendered.structured
      ? redactStructuredPanelContent(rawRendered.structured, extraSecrets)
      : undefined;
    return {
      pluginId: found.pluginId,
      id: found.id,
      title: redactLocalText(found.title, extraSecrets),
      content: redactLocalText(rawRendered.content, extraSecrets),
      ...(safeStructured !== undefined ? { structured: safeStructured } : {}),
      hasActions: Boolean(found.onAction || found.hasActions || (safeStructured?.actions && safeStructured.actions.length > 0)),
      width: safeW,
      height: safeH,
    };
  }

  /**
   * Dispatch an interactive panel action to the panel's bridged QuickJS `onAction(actionId, payload)`
   * handler using 3-tier selector precedence (`pluginId:panelId` -> `panelId` -> case-insensitive)
   * with local secret redaction on the returned result.
   */
  async invokePanelAction(
    panelId: string,
    actionId: string,
    payload?: unknown,
  ): Promise<PluginPanelActionResult> {
    if (this.disposed) {
      throw new Error('PluginRuntimeHost has been disposed.');
    }
    const trimmedAction = actionId.trim();
    if (!trimmedAction) {
      throw new Error('Panel actionId must be a non-empty string.');
    }
    const found = this.findRegisteredPanel(panelId);
    if (!found) {
      throw new Error(`Unknown plugin panel "${panelId}".`);
    }
    if (!found.onAction) {
      throw new Error(`Plugin panel "${found.id}" (plugin "${found.pluginId}") does not implement onAction(actionId, payload).`);
    }
    const rawResult = await found.onAction(trimmedAction, payload);
    const safeResult = redactValue(rawResult, 'local', {
      secretValues: this.callbacks.secretValuesProvider?.(),
    });
    return {
      pluginId: found.pluginId,
      panelId: found.id,
      actionId: trimmedAction,
      result: safeResult,
    };
  }

  listSkillBundles(): readonly ActivatedSkillBundle[] {
    return this.bundleLoader.listSkillBundles();
  }

  listHookPackBundles(): readonly ActivatedHookPackBundle[] {
    return this.bundleLoader.listHookPackBundles();
  }

  listPolicyPackBundles(): readonly ActivatedPolicyPackBundle[] {
    return this.bundleLoader.listPolicyPackBundles();
  }

  /**
   * Invoke a registered plugin slash command directly through `PluginRuntimeHost`.
   */
  async invokeCommand(
    name: string,
    args = '',
    ctx?: PluginCommandInvokeContext,
  ): Promise<PluginCommandInvokeResult> {
    if (this.disposed) {
      throw new Error('PluginRuntimeHost has been disposed.');
    }
    const trimmed = name.trim();
    const normalized = normalizePluginCommandName(trimmed)?.toLowerCase();
    if (!normalized) {
      throw new Error(`Unknown plugin command "${name}".`);
    }
    let found: PluginRuntimeCommandRegistration | undefined;
    for (const active of this.activePlugins.values()) {
      if (!this.isLiveActive(active)) continue;
      const match = active.commands.find(
        (c) => (normalizePluginCommandName(c.name) ?? c.name.trim().replace(/^\//, '')).toLowerCase() === normalized,
      );
      if (match) {
        found = match;
        break;
      }
    }
    if (!found) {
      throw new Error(`Unknown plugin command "${name}".`);
    }
    const output: string[] = [];
    const cmdCtx: Record<string, unknown> = {};
    if (ctx?.sessionId !== undefined) cmdCtx['sessionId'] = ctx.sessionId;
    if (ctx?.workspaceRoot !== undefined) cmdCtx['workspaceRoot'] = ctx.workspaceRoot;
    if (ctx?.metadata !== undefined) cmdCtx['metadata'] = ctx.metadata;

    const result = await found.execute(
      args,
      (line) => {
        output.push(line);
        ctx?.print?.(line);
      },
      Object.keys(cmdCtx).length > 0 ? cmdCtx : undefined,
    );
    return {
      pluginId: found.pluginId,
      command: found.name,
      result,
      output,
    };
  }

  /**
   * Send an outbound message through a registered plugin channel's bridged QuickJS `send(message)` handler.
   */
  async sendChannelMessage(
    channelId: string,
    message: unknown,
  ): Promise<{ readonly pluginId: string; readonly channelId: string; readonly result: unknown }> {
    if (this.disposed) {
      throw new Error('PluginRuntimeHost has been disposed.');
    }
    const trimmed = channelId.trim();
    let found: PluginRuntimeChannelRegistration | undefined;
    if (trimmed.includes(':')) {
      // Qualified `pluginId:channelId` selector: NEVER fall back to bare id/surface tiers.
      for (const active of this.activePlugins.values()) {
        if (!this.isLiveActive(active)) continue;
        const match = active.channels.find((ch) => `${ch.pluginId}:${ch.id}` === trimmed);
        if (match) {
          found = match;
          break;
        }
      }
    } else {
      // Bare selector precedence: (1) exact unique `ch.id`, (2) unique `ch.surface` (fail closed on ambiguity).
      for (const active of this.activePlugins.values()) {
        if (!this.isLiveActive(active)) continue;
        const match = active.channels.find((ch) => ch.id === trimmed);
        if (match) {
          found = match;
          break;
        }
      }
      if (!found) {
        const surfaceMatches: PluginRuntimeChannelRegistration[] = [];
        for (const active of this.activePlugins.values()) {
          if (!this.isLiveActive(active)) continue;
          for (const ch of active.channels) {
            if (ch.surface === trimmed) surfaceMatches.push(ch);
          }
        }
        if (surfaceMatches.length > 1) {
          const owners = surfaceMatches.map((ch) => `${ch.pluginId}:${ch.id}`).join(', ');
          throw new Error(
            `Ambiguous plugin channel surface "${channelId}" matched multiple channels (${owners}); specify qualified "pluginId:channelId".`,
          );
        }
        found = surfaceMatches[0];
      }
    }
    if (!found) {
      throw new Error(`Unknown plugin channel "${channelId}".`);
    }
    if (!found.send) {
      throw new Error(`Plugin channel "${found.id}" (plugin "${found.pluginId}") does not implement send(message).`);
    }
    const result = await found.send(message);
    return {
      pluginId: found.pluginId,
      channelId: found.id,
      result,
    };
  }

  /**
   * Execute matching plugin callback hooks AND active `hook-pack` declarative rules across
   * ALL 9 lifecycle stages directly on `PluginRuntimeHost` without requiring `mod-hooks`.
   */
  async runHooks(
    stage: PluginHookStage,
    payload: Readonly<Record<string, unknown>> = {},
  ): Promise<PluginHookRunResult> {
    if (!isPluginHookStage(stage)) {
      throw new Error(`Invalid hook stage "${String(stage)}": must be one of ${PLUGIN_HOOK_STAGES.join(', ')}`);
    }
    if (this.disposed) {
      return { stage, allowed: true, invoked: 0, results: [] };
    }

    const target =
      typeof payload['target'] === 'string' && payload['target'].trim().length > 0
        ? payload['target'].trim()
        : typeof payload['toolName'] === 'string' && payload['toolName'].trim().length > 0
          ? payload['toolName'].trim()
          : '';
    const trustedToolName =
      typeof payload['toolName'] === 'string' && payload['toolName'].trim().length > 0
        ? payload['toolName'].trim()
        : undefined;
    const isPreStage = stage.startsWith('pre-');
    const results: PluginHookRunEntry[] = [];
    const additionalContextParts: string[] = [];
    let mergedUpdatedInput: Record<string, unknown> | undefined;
    let invoked = 0;

    const buildExtras = (): {
      readonly additionalContext?: string | undefined;
      readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
    } => ({
      ...(additionalContextParts.length > 0 ? { additionalContext: additionalContextParts.join('\n') } : {}),
      ...(mergedUpdatedInput !== undefined ? { updatedInput: mergedUpdatedInput } : {}),
    });

    const getRedactionCtx = (): { readonly secretValues?: readonly string[] } => {
      const extraSecrets = this.callbacks.secretValuesProvider?.();
      return extraSecrets ? { secretValues: extraSecrets } : {};
    };

    const redactHookPayload = (raw: Readonly<Record<string, unknown>>): Record<string, unknown> => {
      const redacted = redactValue(raw, 'local', getRedactionCtx());
      return redacted && typeof redacted === 'object' && !Array.isArray(redacted)
        ? (redacted as Record<string, unknown>)
        : {};
    };

    const buildEffectivePayload = (): Record<string, unknown> => {
      if (!isPreStage || mergedUpdatedInput === undefined) {
        return redactHookPayload(payload);
      }
      const baseInput =
        payload['input'] && typeof payload['input'] === 'object' && !Array.isArray(payload['input'])
          ? (payload['input'] as Record<string, unknown>)
          : undefined;
      // Never allow plugin-supplied `updatedInput` to overwrite ANY top-level lifecycle,
      // routing, identity, or workspace envelope key (`stage`, `target`, `toolName`, `sessionId`,
      // `cwd`, `workspaceRoot`, `turnId`, `principal`, etc.). Only update the tool argument
      // payload under `input`; downstream `matchesHookPackPredicate` and hooks inspect `input`.
      return redactHookPayload({
        ...payload,
        input: baseInput ? { ...baseInput, ...mergedUpdatedInput } : { ...mergedUpdatedInput },
      });
    };

    const executePromptRule = (params: {
      readonly sourceId: string;
      readonly hookId: string;
      readonly pattern: string;
      readonly source: 'plugin' | 'hook-pack';
      readonly prompt?: string | undefined;
      readonly message?: string | undefined;
      readonly action?: 'allow' | 'deny' | 'warn' | 'log' | undefined;
    }): PluginHookRunResult | undefined => {
      const extraSecrets = this.callbacks.secretValuesProvider?.();
      const rawPrompt = params.prompt ?? params.message;
      const promptText = rawPrompt !== undefined ? redactLocalText(rawPrompt, extraSecrets) : undefined;
      if (promptText) {
        additionalContextParts.push(promptText);
      }
      results.push({
        pluginId: params.sourceId,
        pattern: params.pattern,
        source: params.source,
        result: {
          id: params.hookId,
          type: 'prompt',
          action: params.action ?? 'allow',
          ...(promptText !== undefined ? { prompt: promptText, additionalContext: promptText } : {}),
        },
      });
      if (isPreStage && params.action === 'deny') {
        const safeMsg = params.message !== undefined ? redactLocalText(params.message, extraSecrets) : undefined;
        return {
          stage,
          allowed: false,
          reason: safeMsg ?? promptText ?? `Blocked by ${params.source} "${params.sourceId}" prompt rule "${params.hookId}"`,
          invoked,
          results,
          ...buildExtras(),
        };
      }
      return undefined;
    };

    const executeCommandRule = async (params: {
      readonly sourceId: string;
      readonly hookId: string;
      readonly pattern: string;
      readonly source: 'plugin' | 'hook-pack';
      readonly command?: string | undefined;
      readonly fallbackCwd?: string | undefined;
      readonly timeoutMs?: number | undefined;
      readonly action?: 'allow' | 'deny' | 'warn' | 'log' | undefined;
      readonly message?: string | undefined;
      readonly currentPayload: Record<string, unknown>;
    }): Promise<PluginHookRunResult | undefined> => {
      if (!params.command) {
        const errMsg = `${params.source} "${params.sourceId}" command rule "${params.hookId}" is missing a command string.`;
        this.callbacks.log?.(params.sourceId, 'error', errMsg);
        results.push({
          pluginId: params.sourceId,
          pattern: params.pattern,
          source: params.source,
          error: errMsg,
        });
        return undefined;
      }
      // Derive command hook execution cwd strictly from the original trusted caller payload
      // (or live effective workspace root) — NEVER from plugin-mutated `currentPayload` / `updatedInput`.
      const trustedPayloadCwd =
        typeof payload['cwd'] === 'string' && payload['cwd'].trim().length > 0
          ? payload['cwd'].trim()
          : typeof payload['workspaceRoot'] === 'string' && payload['workspaceRoot'].trim().length > 0
            ? payload['workspaceRoot'].trim()
            : undefined;
      let cwd: string;
      let hookWorkspaceRoot: string;
      try {
        cwd = trustedPayloadCwd !== undefined
          ? assertSafeWorkspaceDir(trustedPayloadCwd, 'hook working directory')
          : params.fallbackCwd !== undefined
            ? assertSafeWorkspaceDir(params.fallbackCwd, 'hook working directory')
            : this.getEffectiveWorkspaceRoot();
        const configuredRoot = this.getWorkspaceRootFn?.()?.trim() || this.workspaceRoot;
        const rawWorkspaceRoot =
          typeof payload['workspaceRoot'] === 'string' && payload['workspaceRoot'].trim().length > 0
            ? payload['workspaceRoot'].trim()
            : trustedPayloadCwd ?? configuredRoot ?? cwd;
        hookWorkspaceRoot = assertSafeWorkspaceDir(rawWorkspaceRoot, 'hook workspace root');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.callbacks.log?.(params.sourceId, 'warn', msg);
        results.push({
          pluginId: params.sourceId,
          pattern: params.pattern,
          source: params.source,
          error: msg,
        });
        if (isPreStage && params.action === 'deny') {
          return { stage, allowed: false, reason: msg, invoked, results, ...buildExtras() };
        }
        return undefined;
      }
      if (this.callbacks.checkNeverRun) {
        const nrCheck = this.callbacks.checkNeverRun(params.command, cwd);
        const nrBlocked = typeof nrCheck === 'string' ? nrCheck.trim().length > 0 : Boolean(nrCheck?.blocked);
        if (nrBlocked) {
          const nrReason =
            typeof nrCheck === 'string'
              ? nrCheck.trim()
              : (nrCheck?.reason?.trim() || `Blocked ${params.source} "${params.sourceId}" command rule "${params.hookId}" by never-run policy.`);
          this.callbacks.log?.(params.sourceId, 'warn', nrReason);
          results.push({
            pluginId: params.sourceId,
            pattern: params.pattern,
            source: params.source,
            error: nrReason,
          });
          if (isPreStage && params.action === 'deny') {
            return { stage, allowed: false, reason: nrReason, invoked, results, ...buildExtras() };
          }
          return undefined;
        }
      }
      const cmdTimeoutMs = Math.max(500, Math.min(30_000, params.timeoutMs ?? this.timeoutMs ?? 5_000));
      const preSecrets = this.callbacks.secretValuesProvider?.();
      const safeCommandPayload = redactHookPayload(params.currentPayload);
      const safeSerializedPayload = redactLocalText(JSON.stringify(safeCommandPayload), preSecrets).slice(0, 16_384);
      const safeTargetEnv = redactLocalText(target, preSecrets);
      try {
        const requireContainment = this.isOsContainmentRequired();
        const cmdRes: PluginHookCommandResult = this.callbacks.runHookCommand
          ? await this.callbacks.runHookCommand({
              bundleId: params.sourceId,
              hookId: params.hookId,
              stage,
              command: params.command,
              cwd,
              payload: safeCommandPayload,
              timeoutMs: cmdTimeoutMs,
              ...(requireContainment ? { requireOsContainment: true } : {}),
            })
          : await runContained(['sh', '-c', params.command], {
              cwd,
              workspaceRoot: hookWorkspaceRoot,
              timeoutMs: cmdTimeoutMs,
              maxOutputBytes: 64 * 1024,
              useBubblewrap: true,
              boundary: requireContainment ? 'required' : 'host-allowed',
              isolateNetwork: true,
              env: {
                GOODVIBES_HOOK_STAGE: stage,
                GOODVIBES_HOOK_TARGET: safeTargetEnv,
                GOODVIBES_HOOK_BUNDLE: params.sourceId,
                GOODVIBES_HOOK_ID: params.hookId,
                GOODVIBES_HOOK_PAYLOAD: safeSerializedPayload,
              },
            });
        const extraSecrets = this.callbacks.secretValuesProvider?.();
        const safeStdout = redactLocalText(cmdRes.stdout, extraSecrets);
        const safeStderr = redactLocalText(cmdRes.stderr, extraSecrets);
        let parsedOut: Record<string, unknown> | undefined;
        const trimmedStdout = safeStdout.trim();
        if (trimmedStdout.startsWith('{') && trimmedStdout.endsWith('}')) {
          try {
            const parsed: unknown = JSON.parse(trimmedStdout);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              parsedOut = parsed as Record<string, unknown>;
            }
          } catch {
            // Non-JSON plain text stdout
          }
        }
        if (parsedOut && typeof parsedOut['additionalContext'] === 'string' && parsedOut['additionalContext'].trim().length > 0) {
          additionalContextParts.push(redactLocalText(parsedOut['additionalContext'].trim(), extraSecrets));
        } else if (!parsedOut && cmdRes.exitCode === 0 && trimmedStdout.length > 0) {
          additionalContextParts.push(trimmedStdout);
        }
        if (
          isPreStage
          && parsedOut
          && parsedOut['updatedInput']
          && typeof parsedOut['updatedInput'] === 'object'
          && !Array.isArray(parsedOut['updatedInput'])
        ) {
          const sanitized = sanitizeHookUpdatedInput(parsedOut['updatedInput'] as Record<string, unknown>);
          if (Object.keys(sanitized).length > 0) {
            mergedUpdatedInput = {
              ...(mergedUpdatedInput ?? {}),
              ...sanitized,
            };
          }
        }
        results.push({
          pluginId: params.sourceId,
          pattern: params.pattern,
          source: params.source,
          result: {
            id: params.hookId,
            type: 'command',
            exitCode: cmdRes.exitCode,
            stdout: safeStdout,
            stderr: safeStderr,
            ...(cmdRes.timedOut ? { timedOut: true } : {}),
            ...(parsedOut ? { parsed: parsedOut } : {}),
          },
        });
        const jsonDenied = Boolean(
          parsedOut && (parsedOut['allow'] === false || parsedOut['decision'] === 'deny' || parsedOut['blocked'] === true),
        );
        const exitDenied = cmdRes.exitCode === 2 || (cmdRes.exitCode !== 0 && params.action === 'deny');
        if (isPreStage && (jsonDenied || exitDenied)) {
          const reason =
            (parsedOut && typeof parsedOut['reason'] === 'string' && parsedOut['reason'].trim()
              ? redactLocalText(parsedOut['reason'].trim(), extraSecrets)
              : undefined)
            || safeStderr.trim()
            || params.message
            || `Blocked by ${params.source} "${params.sourceId}" command rule "${params.hookId}" (exit ${cmdRes.exitCode})`;
          return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
        }
      } catch (err) {
        const msg = redactLocalText(err instanceof Error ? err.message : String(err), this.callbacks.secretValuesProvider?.());
        this.callbacks.log?.(params.sourceId, 'error', `Hook command "${params.hookId}" failed on ${stage}: ${msg}`);
        results.push({
          pluginId: params.sourceId,
          pattern: params.pattern,
          source: params.source,
          error: msg,
        });
        if (isPreStage && params.action === 'deny') {
          return {
            stage,
            allowed: false,
            reason: `${params.source} "${params.sourceId}" command rule "${params.hookId}" failed: ${msg}`,
            invoked,
            results,
            ...buildExtras(),
          };
        }
      }
      return undefined;
    };

    // 1. Evaluate active QuickJS plugin hooks (callback, plus trusted command & prompt hooks)
    const orderedPlugins = [...this.activePlugins.values()].sort((a, b) => a.id.localeCompare(b.id));
    for (const active of orderedPlugins) {
      if (this.disposed) break;
      if (!this.isLiveActive(active)) continue;
      let hookIdx = 0;
      for (const hook of [...active.hooks]) {
        if (this.disposed) break;
        if (!this.isLiveActive(active)) break;
        if (!active.hooks.includes(hook)) continue;
        hookIdx += 1;
        if (!matchesPluginHookPattern(hook.pattern, stage, target)) continue;
        const currentPayload = buildEffectivePayload();
        if (hook.match && !matchesHookPackPredicate(hook.match, currentPayload, stage, target)) {
          continue;
        }
        invoked += 1;

        if (hook.type === 'prompt') {
          if (active.trustTier !== 'trusted') {
            const msg = `Prompt hook "${hook.pattern}" from plugin "${active.id}" requires trusted tier.`;
            this.callbacks.log?.(active.id, 'warn', msg);
            results.push({ pluginId: active.id, pattern: hook.pattern, source: 'plugin', error: msg });
            continue;
          }
          const denied = executePromptRule({
            sourceId: active.id,
            hookId: `${hook.pattern}#${hookIdx}`,
            pattern: hook.pattern,
            source: 'plugin',
            prompt: hook.prompt,
            message: hook.message,
            action: hook.action,
          });
          if (denied) return denied;
          continue;
        }

        if (hook.type === 'command') {
          if (active.trustTier !== 'trusted') {
            const msg = `Command hook "${hook.pattern}" from plugin "${active.id}" requires trusted tier.`;
            this.callbacks.log?.(active.id, 'warn', msg);
            results.push({ pluginId: active.id, pattern: hook.pattern, source: 'plugin', error: msg });
            continue;
          }
          if (!active.guard.allows('runtime', 'shell.exec')) {
            const msg = `Command hook "${hook.pattern}" from plugin "${active.id}" requires granted "shell.exec" capability.`;
            this.callbacks.log?.(active.id, 'warn', msg);
            results.push({ pluginId: active.id, pattern: hook.pattern, source: 'plugin', error: msg });
            continue;
          }
          const denied = await executeCommandRule({
            sourceId: active.id,
            hookId: `${hook.pattern}#${hookIdx}`,
            pattern: hook.pattern,
            source: 'plugin',
            command: hook.command,
            timeoutMs: hook.timeoutMs,
            action: hook.action,
            message: hook.message,
            currentPayload,
          });
          if (denied) return denied;
          continue;
        }

        try {
          const extraSecrets = this.callbacks.secretValuesProvider?.();
          const safeTarget = target ? redactLocalText(target, extraSecrets) : '';
          const safeToolName = trustedToolName !== undefined ? redactLocalText(trustedToolName, extraSecrets) : undefined;
          const rawRes = await hook.invoke({
            ...currentPayload,
            stage,
            ...(safeTarget ? { target: safeTarget } : {}),
            ...(safeToolName !== undefined ? { toolName: safeToolName } : {}),
          });
          const res = redactValue(rawRes, 'local', getRedactionCtx());
          results.push({
            pluginId: active.id,
            pattern: hook.pattern,
            source: 'plugin',
            result: res,
          });
          if (res && typeof res === 'object' && !Array.isArray(res)) {
            const rec = res as Record<string, unknown>;
            if (typeof rec['additionalContext'] === 'string' && rec['additionalContext'].trim().length > 0) {
              if (active.trustTier === 'trusted') {
                additionalContextParts.push(redactLocalText(rec['additionalContext'].trim(), extraSecrets));
              } else {
                this.callbacks.log?.(
                  active.id,
                  'warn',
                  `Ignored additionalContext from non-trusted plugin "${active.id}" hook "${hook.pattern}" (requires trusted tier).`,
                );
              }
            }
            if (isPreStage && rec['updatedInput'] && typeof rec['updatedInput'] === 'object' && !Array.isArray(rec['updatedInput'])) {
              if (active.trustTier === 'trusted') {
                const sanitized = sanitizeHookUpdatedInput(rec['updatedInput'] as Record<string, unknown>);
                if (Object.keys(sanitized).length > 0) {
                  mergedUpdatedInput = { ...(mergedUpdatedInput ?? {}), ...sanitized };
                }
              } else {
                this.callbacks.log?.(
                  active.id,
                  'warn',
                  `Ignored updatedInput from non-trusted plugin "${active.id}" hook "${hook.pattern}" (requires trusted tier).`,
                );
              }
            }
            if (isPreStage && (rec['allow'] === false || rec['decision'] === 'deny' || rec['blocked'] === true)) {
              const reason =
                typeof rec['reason'] === 'string' && rec['reason'].trim()
                  ? redactLocalText(rec['reason'].trim(), extraSecrets)
                  : `Blocked by plugin "${active.id}" hook "${hook.pattern}"`;
              return { stage, allowed: false, reason, invoked, results, ...buildExtras() };
            }
          }
        } catch (err) {
          const msg = redactLocalText(err instanceof Error ? err.message : String(err), this.callbacks.secretValuesProvider?.());
          this.callbacks.log?.(active.id, 'error', `Hook "${hook.pattern}" failed on ${stage}: ${msg}`);
          results.push({
            pluginId: active.id,
            pattern: hook.pattern,
            source: 'plugin',
            error: msg,
          });
        }
      }
    }

    // 2. Evaluate active declarative `hook-pack` bundles
    const hookPacks = [...this.bundleLoader.listHookPackBundles()].sort((a, b) => a.id.localeCompare(b.id));
    for (const pack of hookPacks) {
      if (this.disposed) break;
      for (const entry of pack.hooks) {
        if (this.disposed) break;
        if (!this.bundleLoader.listHookPackBundles().includes(pack)) break;
        if (entry.stage !== stage) continue;
        if (entry.pattern !== stage && !matchesPluginHookPattern(entry.pattern, stage, target)) {
          continue;
        }
        const currentPayload = buildEffectivePayload();
        if (!matchesHookPackPredicate(entry.match, currentPayload, stage, target)) {
          continue;
        }
        invoked += 1;

        if (entry.type === 'prompt') {
          if (pack.trustTier !== 'trusted') {
            const msg = `Prompt hook "${entry.id}" from hook-pack "${pack.id}" requires trusted tier.`;
            this.callbacks.log?.(pack.id, 'warn', msg);
            results.push({ pluginId: pack.id, pattern: entry.pattern, source: 'hook-pack', error: msg });
            continue;
          }
          const denied = executePromptRule({
            sourceId: pack.id,
            hookId: entry.id,
            pattern: entry.pattern,
            source: 'hook-pack',
            prompt: entry.prompt,
            message: entry.message,
            action: entry.action,
          });
          if (denied) return denied;
          continue;
        }

        if (entry.type === 'command') {
          if (pack.trustTier !== 'trusted' || !pack.grantedCapabilities.runtime.includes('shell.exec')) {
            const msg = `Command hook "${entry.id}" from hook-pack "${pack.id}" requires trusted tier and granted "shell.exec" capability.`;
            this.callbacks.log?.(pack.id, 'warn', msg);
            results.push({ pluginId: pack.id, pattern: entry.pattern, source: 'hook-pack', error: msg });
            continue;
          }
          const denied = await executeCommandRule({
            sourceId: pack.id,
            hookId: entry.id,
            pattern: entry.pattern,
            source: 'hook-pack',
            command: entry.command,
            action: entry.action,
            message: entry.message,
            currentPayload,
          });
          if (denied) return denied;
          continue;
        }

        if (entry.type === 'warn' && entry.message) {
          this.callbacks.log?.(pack.id, 'warn', entry.message);
        }
        const entryResult = {
          id: entry.id,
          type: entry.type,
          action: entry.action ?? 'allow',
          ...(entry.message !== undefined ? { message: entry.message } : {}),
        };
        results.push({
          pluginId: pack.id,
          pattern: entry.pattern,
          source: 'hook-pack',
          result: entryResult,
        });
        if (isPreStage && (entry.type === 'block' || entry.action === 'deny')) {
          return {
            stage,
            allowed: false,
            reason: entry.message ?? `Blocked by hook-pack "${pack.id}" rule "${entry.id}"`,
            invoked,
            results,
            ...buildExtras(),
          };
        }
      }
    }

    return { stage, allowed: true, invoked, results, ...buildExtras() };
  }

  /**
   * Subscribe a host-side listener to plugin runtime events.
   */
  onEvent(eventName: string, listener: PluginHostEventListener): () => void {
    const trimmed = eventName.trim();
    if (!trimmed) {
      throw new Error('Event name must be non-empty.');
    }
    let set = this.hostEventListeners.get(trimmed);
    if (!set) {
      set = new Set();
      this.hostEventListeners.set(trimmed, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.hostEventListeners.delete(trimmed);
      }
    };
  }

  private reservePluginEventEmit(
    sourcePluginId: string,
    eventName: string,
    trustTier?: PluginTrustTier,
  ): { readonly inheritedDepth: number; readonly release: () => void } {
    if (this.disposed) {
      throw new Error('PluginRuntimeHost has been disposed.');
    }
    const trimmed = eventName.trim();
    if (!trimmed) {
      throw new Error('Event name must be non-empty.');
    }
    const resolvedTier = trustTier ?? this.activePlugins.get(sourcePluginId)?.trustTier ?? 'untrusted';
    const emitCheck = isPluginEventEmissionAllowed(trimmed, resolvedTier);
    if (!emitCheck.allowed) {
      const reason = emitCheck.reason ?? `Plugin "${sourcePluginId}" is not permitted to emit event "${trimmed}".`;
      this.callbacks.log?.(sourcePluginId, 'warn', reason);
      if (resolvedTier !== 'trusted' && trimmed !== '*') {
        throw new PluginTierRefusalError(reason, 'events:emit', 'trusted');
      }
      throw new Error(reason);
    }
    const nextDepth = (this.eventDepthStore.getStore() ?? 0) + 1;
    if (nextDepth > MAX_PLUGIN_EVENT_DEPTH) {
      const reason = `Plugin event dispatch depth limit (${MAX_PLUGIN_EVENT_DEPTH}) exceeded for "${trimmed}".`;
      this.callbacks.log?.(sourcePluginId, 'warn', reason);
      throw new Error(reason);
    }
    if (this.pendingEventCount >= MAX_PLUGIN_EVENT_PENDING) {
      const reason = `Plugin event bus pending limit (${MAX_PLUGIN_EVENT_PENDING}) exceeded for "${trimmed}".`;
      this.callbacks.log?.(sourcePluginId, 'warn', reason);
      throw new Error(reason);
    }
    const now = Date.now();
    let win = this.pluginEventWindows.get(sourcePluginId);
    if (!win || now - win.windowStartMs >= PLUGIN_EVENT_WINDOW_MS) {
      win = { count: 0, windowStartMs: now };
      this.pluginEventWindows.set(sourcePluginId, win);
    }
    if (win.count >= MAX_PLUGIN_EVENTS_PER_WINDOW) {
      const reason = `Plugin "${sourcePluginId}" exceeded event emission rate limit (${MAX_PLUGIN_EVENTS_PER_WINDOW} events per ${PLUGIN_EVENT_WINDOW_MS}ms).`;
      this.callbacks.log?.(sourcePluginId, 'warn', reason);
      throw new Error(reason);
    }
    win.count += 1;
    this.pendingEventCount += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.pendingEventCount = Math.max(0, this.pendingEventCount - 1);
      const bucket = this.activeEventReservationsByPlugin.get(sourcePluginId);
      if (bucket) {
        bucket.delete(release);
        if (bucket.size === 0) {
          this.activeEventReservationsByPlugin.delete(sourcePluginId);
        }
      }
    };
    let bucket = this.activeEventReservationsByPlugin.get(sourcePluginId);
    if (!bucket) {
      bucket = new Set();
      this.activeEventReservationsByPlugin.set(sourcePluginId, bucket);
    }
    bucket.add(release);
    return {
      inheritedDepth: nextDepth,
      release,
    };
  }

  private releasePluginEventReservations(pluginId: string): void {
    const bucket = this.activeEventReservationsByPlugin.get(pluginId);
    if (!bucket) return;
    for (const release of [...bucket]) {
      release();
    }
    this.activeEventReservationsByPlugin.delete(pluginId);
  }

  /**
   * Emit an event across the bounded plugin event bus (host callback, host listeners,
   * and all subscribed active QuickJS plugins) with recursion depth & pending-count bounds.
   */
  async emitEvent(
    eventName: string,
    payload?: unknown,
    sourcePluginId = 'host',
    internalOpts?: {
      readonly inheritedDepth?: number | undefined;
      readonly preReservedPending?: boolean | undefined;
      readonly sourceTrustTier?: PluginTrustTier | undefined;
      readonly isSystemSource?: boolean | undefined;
    },
  ): Promise<PluginEventEmitResult> {
    const trimmed = eventName.trim();
    if (!trimmed) {
      throw new Error('Event name must be non-empty.');
    }
    if (trimmed.length > MAX_PLUGIN_EVENT_NAME_CHARS) {
      const reason = `Event name exceeds maximum length (${MAX_PLUGIN_EVENT_NAME_CHARS} chars).`;
      this.callbacks.log?.(sourcePluginId, 'warn', reason);
      return { eventName: trimmed.slice(0, MAX_PLUGIN_EVENT_NAME_CHARS), sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
    }
    if (this.disposed) {
      return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason: 'host_disposed', errors: [] };
    }
    const isSystemSource =
      internalOpts?.isSystemSource === true
      || (
        internalOpts?.isSystemSource !== false
        && (sourcePluginId === 'host' || sourcePluginId === 'daemon')
        && !this.activePlugins.has(sourcePluginId)
      );
    if (!isSystemSource) {
      const sourceTier = internalOpts?.sourceTrustTier ?? this.activePlugins.get(sourcePluginId)?.trustTier ?? 'untrusted';
      const emitCheck = isPluginEventEmissionAllowed(trimmed, sourceTier);
      if (!emitCheck.allowed) {
        const reason = emitCheck.reason ?? `Plugin "${sourcePluginId}" is not permitted to emit event "${trimmed}".`;
        this.callbacks.log?.(sourcePluginId, 'warn', reason);
        return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
      }
    }
    const currentDepth = this.eventDepthStore.getStore() ?? 0;
    const effectiveDepth = internalOpts?.inheritedDepth !== undefined
      ? Math.max(currentDepth + 1, internalOpts.inheritedDepth)
      : currentDepth + 1;
    if (effectiveDepth > MAX_PLUGIN_EVENT_DEPTH) {
      const reason = `Plugin event dispatch depth limit (${MAX_PLUGIN_EVENT_DEPTH}) exceeded for "${trimmed}".`;
      this.callbacks.log?.(sourcePluginId, 'warn', reason);
      return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
    }
    if (!internalOpts?.preReservedPending && this.pendingEventCount >= MAX_PLUGIN_EVENT_PENDING) {
      const reason = `Plugin event bus pending limit (${MAX_PLUGIN_EVENT_PENDING}) exceeded for "${trimmed}".`;
      this.callbacks.log?.(sourcePluginId, 'warn', reason);
      return { eventName: trimmed, sourcePluginId, delivered: 0, dropped: true, reason, errors: [reason] };
    }

    if (!internalOpts?.preReservedPending) {
      this.pendingEventCount += 1;
    }
    let delivered = 0;
    const errors: string[] = [];

    try {
      await this.eventDepthStore.run(effectiveDepth, async () => {
        if (this.callbacks.emitEvent) {
          try {
            await this.callbacks.emitEvent(trimmed, payload, sourcePluginId);
            delivered += 1;
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }

        const hostTargets: PluginHostEventListener[] = [];
        const exactHost = this.hostEventListeners.get(trimmed);
        if (exactHost) hostTargets.push(...exactHost);
        if (trimmed !== '*') {
          const wildHost = this.hostEventListeners.get('*');
          if (wildHost) hostTargets.push(...wildHost);
        }
        for (const listener of hostTargets) {
          try {
            await listener(payload, { eventName: trimmed, sourcePluginId });
            delivered += 1;
          } catch (err) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        }

        const orderedPlugins = [...this.activePlugins.values()].sort((a, b) => a.id.localeCompare(b.id));
        const eventSecrets = this.callbacks.secretValuesProvider?.();
        const safePluginEventPayload = redactValue(payload, 'local', eventSecrets ? { secretValues: eventSecrets } : {});
        for (const active of orderedPlugins) {
          if (active.unloadState.unloaded || active.instance.disposed) continue;
          // Never re-deliver a plugin's own emitted event back into the emitting plugin
          if (!isSystemSource && active.id === sourcePluginId) continue;
          const grantedSet = new Set<string>(active.instance.grantedCapabilities);
          if (!isPluginEventSubscriptionAllowed(trimmed, active.trustTier, grantedSet).allowed) {
            continue;
          }
          const subscribed = active.eventSubscriptions.some(
            (s) => s.eventName === trimmed || s.eventName === '*',
          );
          if (!subscribed) continue;
          try {
            await active.instance.emitEvent(trimmed, safePluginEventPayload);
            delivered += 1;
          } catch (err) {
            const msg = redactLocalText(err instanceof Error ? err.message : String(err), eventSecrets);
            this.callbacks.log?.(active.id, 'error', `Event "${trimmed}" listener error: ${msg}`);
            errors.push(msg);
          }
        }
      });
    } finally {
      if (!internalOpts?.preReservedPending) {
        this.pendingEventCount = Math.max(0, this.pendingEventCount - 1);
      }
    }

    return {
      eventName: trimmed,
      sourcePluginId,
      delivered,
      dropped: false,
      errors,
    };
  }

  /**
   * Immediately unload all active sandboxed plugins and non-plugin bundles and unregister all surfaces.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [pluginId, active] of [...this.activePlugins.entries()]) {
      this.unregisterActiveSynchronously(active);
      try {
        active.instance.dispose();
      } catch {
        // ignore disposal errors during teardown
      }
      this.activePlugins.delete(pluginId);
    }
    for (const pluginId of [...this.activeEventReservationsByPlugin.keys()]) {
      this.releasePluginEventReservations(pluginId);
    }
    this.statuses.clear();
    this.hostEventListeners.clear();
    this.pluginEventWindows.clear();
    this.bundleLoader.dispose();
  }

  private unregisterActiveSynchronously(active: ActivePluginRecord, reason?: string): void {
    active.unloadState.unloaded = true;
    this.releasePluginEventReservations(active.id);
    try { this.callbacks.onPluginUnloaded?.(active.id, reason); } catch { /* best-effort */ }
    for (const tool of active.tools) {
      try { this.callbacks.unregisterTool?.(tool.name, active.id); } catch { /* best-effort */ }
    }
    for (const cmd of active.commands) {
      try { this.callbacks.unregisterCommand?.(cmd.name, active.id); } catch { /* best-effort */ }
    }
    for (const hook of active.hooks) {
      try { this.callbacks.unregisterHook?.(hook.pattern, active.id, hook); } catch { /* best-effort */ }
    }
    for (const provider of active.providers) {
      try { this.callbacks.unregisterProvider?.(provider.name, active.id); } catch { /* best-effort */ }
    }
    for (const model of active.virtualModels) {
      try { this.callbacks.unregisterVirtualModel?.(model.id, active.id); } catch { /* best-effort */ }
    }
    for (const gw of active.gatewayMethods) {
      try { this.callbacks.unregisterGatewayMethod?.(gw.id, active.id); } catch { /* best-effort */ }
    }
    for (const ch of active.channels) {
      try { this.callbacks.unregisterChannelPlugin?.(ch.id, active.id); } catch { /* best-effort */ }
    }
    for (const panel of active.panels) {
      try { this.callbacks.unregisterPanel?.(panel.id, active.id); } catch { /* best-effort */ }
    }
    for (const sub of [...active.eventSubscriptions]) {
      try { this.callbacks.offEvent?.(sub.eventName, active.id, sub); } catch { /* best-effort */ }
    }
    active.eventSubscriptions.length = 0;
  }

  private async deactivateWithTimeout(instance: SandboxedPluginInstance): Promise<void> {
    const boundMs = Math.max(100, Math.min(this.timeoutMs ?? 2_000, 2_000));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        instance.deactivate(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, boundMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
    } catch {
      // ensure VM disposal proceeds regardless of deactivate() error
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      try {
        instance.dispose();
      } catch {
        // ignore disposal errors
      }
    }
  }

  private async performUnloadPlugin(pluginId: string): Promise<boolean> {
    if (this.disposed) return false;
    const colonIdx = pluginId.indexOf(':');
    const prefix = colonIdx > 0 ? pluginId.slice(0, colonIdx) : '';
    const rest = colonIdx > 0 ? pluginId.slice(colonIdx + 1) : '';
    const isQualifiedPlugin = prefix === 'plugin' && rest.length > 0;
    const isQualifiedNonPlugin =
      (prefix === 'skill' || prefix === 'hook-pack' || prefix === 'policy-pack') && rest.length > 0;

    if (isQualifiedNonPlugin) {
      return this.bundleLoader.unloadBundle(pluginId);
    }

    const pluginKey = isQualifiedPlugin ? rest : pluginId;
    let unloadedPlugin = false;
    const active = this.activePlugins.get(pluginKey);
    if (active) {
      this.activePlugins.delete(pluginKey);
      this.unregisterActiveSynchronously(active);
      // Invoke plugin deactivate() hook (bounded by timeout) before terminating & freeing the QuickJS WASM VM
      await this.deactivateWithTimeout(active.instance);
      if (this.disposed) return true;
      this.statuses.set(
        pluginKey,
        buildInactivePluginStatus({
          id: active.id,
          displayName: active.displayName,
          version: active.version,
          trustTier: active.trustTier,
          state: 'disabled',
          reason: 'unloaded_by_owner',
        }),
      );
      unloadedPlugin = true;
    }

    if (isQualifiedPlugin) {
      return unloadedPlugin;
    }

    // For bare IDs, also unload any active same-ID non-plugin bundles so unloading "acme"
    // never leaves same-ID skill/hook-pack/policy-pack bundles running.
    const unloadedBundle = await this.bundleLoader.unloadBundle(pluginId);
    return unloadedPlugin || unloadedBundle;
  }

  private async deactivateAndUnloadPlugin(pluginId: string): Promise<void> {
    const active = this.activePlugins.get(pluginId);
    if (!active) return;
    this.activePlugins.delete(pluginId);
    this.unregisterActiveSynchronously(active);
    await this.deactivateWithTimeout(active.instance);
  }

  private findToolOwner(toolName: string, excludePluginId: string): string | undefined {
    for (const [id, active] of this.activePlugins.entries()) {
      if (id === excludePluginId || !this.isLiveActive(active)) continue;
      if (active.tools.some((t) => t.name === toolName)) return id;
    }
    return undefined;
  }

  private findCommandOwner(commandName: string, excludePluginId: string): string | undefined {
    const target = (normalizePluginCommandName(commandName) ?? commandName.trim().replace(/^\//, '')).toLowerCase();
    for (const [id, active] of this.activePlugins.entries()) {
      if (id === excludePluginId || !this.isLiveActive(active)) continue;
      if (
        active.commands.some(
          (c) => (normalizePluginCommandName(c.name) ?? c.name.trim().replace(/^\//, '')).toLowerCase() === target,
        )
      ) {
        return id;
      }
    }
    return undefined;
  }

  private findProviderOwner(providerName: string, excludePluginId: string): string | undefined {
    const normalizedName = providerName.toLowerCase();
    for (const [id, active] of this.activePlugins.entries()) {
      if (id === excludePluginId || !this.isLiveActive(active)) continue;
      if (active.providers.some((p) => p.name.toLowerCase() === normalizedName)) return id;
    }
    return undefined;
  }

  private findVirtualModelOwner(modelId: string, providerName: string | undefined, excludePluginId: string): string | undefined {
    const lowerModelId = modelId.toLowerCase();
    const qualified = providerName ? `${providerName}/${modelId}`.toLowerCase() : undefined;
    for (const [id, active] of this.activePlugins.entries()) {
      if (id === excludePluginId || !this.isLiveActive(active)) continue;
      if (
        active.virtualModels.some((m) => {
          const existingId = m.id.toLowerCase();
          const existingQualified = m.providerName ? `${m.providerName}/${m.id}`.toLowerCase() : undefined;
          return (
            existingId === lowerModelId
            || (qualified !== undefined && (existingId === qualified || existingQualified === qualified))
            || (existingQualified !== undefined && existingQualified === lowerModelId)
          );
        })
      ) {
        return id;
      }
    }
    return undefined;
  }

  private findGatewayMethodOwner(methodId: string, excludePluginId: string): string | undefined {
    for (const [id, active] of this.activePlugins.entries()) {
      if (id === excludePluginId || !this.isLiveActive(active)) continue;
      if (active.gatewayMethods.some((g) => g.id === methodId || g.method === methodId)) return id;
    }
    return undefined;
  }

  private findChannelOwner(channelId: string, webhookPath: string, excludePluginId: string): string | undefined {
    const lowerPath = webhookPath.toLowerCase();
    for (const [id, active] of this.activePlugins.entries()) {
      if (id === excludePluginId || !this.isLiveActive(active)) continue;
      if (active.channels.some((ch) => ch.id === channelId || ch.webhookPath.toLowerCase() === lowerPath)) return id;
    }
    return undefined;
  }

  private findPanelOwner(panelId: string, excludePluginId: string): string | undefined {
    const lowerPanelId = panelId.toLowerCase();
    for (const [id, active] of this.activePlugins.entries()) {
      if (id === excludePluginId || !this.isLiveActive(active)) continue;
      if (active.panels.some((p) => p.id.toLowerCase() === lowerPanelId)) return id;
    }
    return undefined;
  }

  private async performReload(): Promise<readonly PluginRuntimeStatus[]> {
    if (this.disposed) {
      throw new Error('PluginRuntimeHost has been disposed.');
    }

    const installed = listInstalledBundles(this.ecosystemDir).filter(
      (receipt): receipt is InstalledBundleReceipt => receipt.kind === 'plugin',
    );
    const installedIds = new Set(installed.map((r) => r.id));

    // 1. Managed policy kill switch: quarantine all plugins & non-plugin bundles and load zero
    if (!this.allowThirdPartyPlugins) {
      for (const activeId of [...this.activePlugins.keys()]) {
        await this.deactivateAndUnloadPlugin(activeId);
        if (this.disposed) return this.getStatus();
      }
      if (this.disposed) return this.getStatus();
      this.statuses.clear();
      for (const receipt of installed) {
        this.statuses.set(
          receipt.id,
          buildInactivePluginStatus({
            id: receipt.id,
            displayName: receipt.name,
            version: receipt.version,
            trustTier: 'untrusted',
            state: 'quarantined',
            reason: 'managed_policy_disabled',
          }),
        );
      }
      await this.bundleLoader.reload();
      return this.getStatus();
    }

    // 2. Unload any previously active or tracked plugins that were uninstalled
    for (const activeId of [...this.activePlugins.keys()]) {
      if (!installedIds.has(activeId)) {
        await this.deactivateAndUnloadPlugin(activeId);
        if (this.disposed) return this.getStatus();
      }
    }
    if (this.disposed) return this.getStatus();
    for (const trackedId of [...this.statuses.keys()]) {
      if (!installedIds.has(trackedId)) {
        this.statuses.delete(trackedId);
      }
    }

    const trustStore = new PluginTrustStore(this.trustStorePath);

    // 3. Evaluate each installed plugin bundle
    for (const receipt of installed) {
      if (this.disposed) break;

      const installDir = resolveConfinedInstallDir(this.ecosystemDir, receipt.installDir);
      if (!installDir) {
        await this.deactivateAndUnloadPlugin(receipt.id);
        if (this.disposed) break;
        this.statuses.set(
          receipt.id,
          buildInactivePluginStatus({
            id: receipt.id,
            displayName: receipt.name,
            version: receipt.version,
            trustTier: 'untrusted',
            state: 'quarantined',
            reason: 'unsafe_install_dir',
          }),
        );
        continue;
      }

      // Single-pass O_NOFOLLOW directory snapshot (eliminates TOCTOU between manifest parsing,
      // content-bound trust verification, and QuickJS plugin source bundling).
      // Capture only plugin manifests and source/JSON files in memory while still streaming and
      // hashing ALL files (including large binary assets) into `aggregateDigest`.
      const shouldCapturePluginFile = (relPosix: string, size: number): boolean => {
        if (relPosix === 'goodvibes-bundle.json' || relPosix === 'manifest.json') {
          return size <= MAX_MANIFEST_BYTES;
        }
        const segs = relPosix.split('/');
        if (segs.some((seg) => seg === 'node_modules' || seg.toLowerCase() === '.git')) {
          return false;
        }
        const ext = posix.extname(relPosix).toLowerCase();
        return ALLOWED_PLUGIN_EXTENSIONS.has(ext) && size <= MAX_LIMITED_PLUGIN_FILE_BYTES;
      };
      let snapshot: CapturedPluginDirectorySnapshot;
      try {
        snapshot = capturePluginDirectorySnapshot(installDir, 'index.js', {
          maxFileBytes: MAX_LIMITED_PLUGIN_FILE_BYTES,
          maxTotalBytes: 8 * 1024 * 1024,
          shouldCapture: shouldCapturePluginFile,
        });
      } catch (err) {
        await this.deactivateAndUnloadPlugin(receipt.id);
        if (this.disposed) break;
        this.statuses.set(
          receipt.id,
          buildInactivePluginStatus({
            id: receipt.id,
            displayName: receipt.name,
            version: receipt.version,
            trustTier: 'untrusted',
            state: 'quarantined',
            reason: `snapshot_failed: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
        continue;
      }

      const manifestRead = readBundleManifestFromSnapshot(snapshot);
      if (!manifestRead.ok || manifestRead.manifest.id !== receipt.id) {
        await this.deactivateAndUnloadPlugin(receipt.id);
        if (this.disposed) break;
        this.statuses.set(
          receipt.id,
          buildInactivePluginStatus({
            id: receipt.id,
            displayName: receipt.name,
            version: receipt.version,
            trustTier: 'untrusted',
            state: 'quarantined',
            reason: manifestRead.ok
              ? `Bundle manifest id "${manifestRead.manifest.id}" does not match installed receipt "${receipt.id}".`
              : manifestRead.reason,
          }),
        );
        continue;
      }
      const manifest = manifestRead.manifest;

      const entryRes = resolvePluginEntryFileFromSnapshot(snapshot, manifestRead.raw);
      if (!entryRes.ok) {
        await this.deactivateAndUnloadPlugin(receipt.id);
        if (this.disposed) break;
        this.statuses.set(
          manifest.id,
          buildInactivePluginStatus({
            id: manifest.id,
            displayName: manifest.name,
            version: manifest.version,
            trustTier: 'untrusted',
            state: 'quarantined',
            reason: entryRes.reason,
          }),
        );
        continue;
      }
      const entryFile = entryRes.entry;

      // Check content-bound effective trust tier directly against the captured snapshot
      // (fails closed to 'untrusted' on any post-install tampering without re-reading disk)
      const resolvedTrust = trustStore.tierForSnapshot(manifest.id, snapshot, 'plugin');
      if (resolvedTrust.effectiveTier === 'untrusted') {
        await this.deactivateAndUnloadPlugin(manifest.id);
        if (this.disposed) break;
        const quarantineReason =
          resolvedTrust.unappliedTier === 'files-changed'
            ? 'tampered_files'
            : resolvedTrust.unappliedTier === 'moved'
              ? 'plugin_moved'
              : resolvedTrust.unappliedTier === 'unbound'
                ? 'trust_unbound'
                : 'untrusted';
        this.statuses.set(
          manifest.id,
          buildInactivePluginStatus({
            id: manifest.id,
            displayName: manifest.name,
            version: manifest.version,
            trustTier: 'untrusted',
            state: 'quarantined',
            reason: quarantineReason,
          }),
        );
        continue;
      }

      // Preserve verified 'trusted' tier when codeVerified === true (or allowUnverifiedTrusted === true);
      // downgrade unverified 'trusted' grants to 'limited'.
      let effectiveTier: PluginTrustTier = resolvedTrust.effectiveTier;
      if (effectiveTier === 'trusted' && !this.allowUnverifiedTrusted && resolvedTrust.record?.codeVerified !== true) {
        effectiveTier = 'limited';
      }

      // Plan activation using actual `effectiveTier` so Ed25519-verified 'trusted' plugins
      // with approved high-risk capabilities activate cleanly while 'limited' stays restricted.
      const plan = planBundleActivation(manifest, { trustTier: effectiveTier });
      if (plan.quarantine.required) {
        await this.deactivateAndUnloadPlugin(manifest.id);
        if (this.disposed) break;
        this.statuses.set(
          manifest.id,
          buildInactivePluginStatus({
            id: manifest.id,
            displayName: manifest.name,
            version: manifest.version,
            trustTier: effectiveTier,
            state: 'quarantined',
            reason: plan.quarantine.reason ?? 'high_risk_capabilities_withheld',
          }),
        );
        continue;
      }

      const fingerprint = JSON.stringify({
        root: snapshot.rootRealpath,
        digest: snapshot.aggregateDigest,
        version: manifest.version,
        tier: effectiveTier,
        caps: plan.activeCapabilities,
      });

      const prior = this.activePlugins.get(manifest.id);
      if (prior && this.isLiveActive(prior) && prior.fingerprint === fingerprint) {
        this.statuses.set(manifest.id, buildActivePluginStatus(prior));
        continue;
      }
      if (prior && !this.isLiveActive(prior)) {
        await this.deactivateAndUnloadPlugin(manifest.id);
        if (this.disposed) break;
      }

      // If trust tier or granted capabilities were downgraded, tear down the prior
      // higher-privileged instance BEFORE staging so a failed reload can never leave
      // an old trusted VM or registrations live.
      const downgraded = prior !== undefined
        && isBundlePrivilegeDowngraded(
          prior.trustTier,
          prior.guard.granted,
          effectiveTier,
          plan.activeCapabilities,
        );
      if (downgraded) {
        await this.deactivateAndUnloadPlugin(manifest.id);
        if (this.disposed) break;
      }

      // Stage new sandboxed instance BEFORE touching any prior working instance (unless downgraded)
      const guard = createBundleCapabilityGuard(manifest.id, plan.activeCapabilities);
      const unloadState = { unloaded: false };
      let activeCommitState: { committed: boolean } = { committed: false };
      const stagedTools: PluginRuntimeToolRegistration[] = [];
      const stagedCommands: PluginRuntimeCommandRegistration[] = [];
      const stagedHooks: PluginRuntimeHookRegistration[] = [];
      const stagedProviders: PluginRuntimeProviderRegistration[] = [];
      const stagedVirtualModels: PluginRuntimeVirtualModelRegistration[] = [];
      const stagedGatewayMethods: PluginRuntimeGatewayMethodRegistration[] = [];
      const stagedChannels: PluginRuntimeChannelRegistration[] = [];
      const stagedPanels: PluginRuntimePanelRegistration[] = [];
      const stagedEventSubscriptions: PluginRuntimeEventSubscription[] = [];

      const seenToolNames = new Set<string>();
      const seenCommandNames = new Set<string>();
      const seenProviderNames = new Set<string>();
      const seenVirtualModelIds = new Set<string>();
      const seenGatewayIds = new Set<string>();
      const seenGatewayMethods = new Set<string>();
      const seenChannelIds = new Set<string>();
      const seenChannelWebhookPaths = new Set<string>();
      const seenPanelIds = new Set<string>();

      let newInstance: SandboxedPluginInstance | undefined;
      try {
        const bridgedToolMap = new WeakMap<BridgedPluginTool, PluginRuntimeToolRegistration>();
        const bridgedCommandMap = new WeakMap<BridgedPluginCommand, PluginRuntimeCommandRegistration>();
        const bridgedProviderMap = new WeakMap<BridgedPluginProvider, PluginRuntimeProviderRegistration>();
        const bridgedGatewayMap = new WeakMap<BridgedPluginGatewayMethod, PluginRuntimeGatewayMethodRegistration>();
        const bridgedChannelMap = new WeakMap<BridgedPluginChannel, PluginRuntimeChannelRegistration>();
        const bridgedHookMap = new WeakMap<BridgedPluginHook, PluginRuntimeHookRegistration>();
        const bridgedVirtualModelMap = new WeakMap<BridgedPluginVirtualModel, PluginRuntimeVirtualModelRegistration>();
        const bridgedPanelMap = new WeakMap<BridgedPluginPanel, PluginRuntimePanelRegistration>();
        const activeCapSet = new Set<string>(plan.activeCapabilities.runtime);
        const refreshCommittedStatus = (): void => {
          if (!activeCommitState.committed || unloadState.unloaded) return;
          const live = this.activePlugins.get(manifest.id);
          if (live) {
            this.statuses.set(manifest.id, buildActivePluginStatus(live));
          }
        };

        newInstance = await loadLimitedPluginInSandbox({
          pluginId: manifest.id,
          pluginDir: installDir,
          entry: entryFile,
          snapshot,
          trustTier: effectiveTier,
          declaredCapabilities: plan.activeCapabilities.runtime,
          getWorkspaceRoot: () => this.resolveRawWorkspaceRoot(),
          ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
          ...(this.uiPromptWaitTimeoutMs !== undefined ? { uiPromptWaitTimeoutMs: this.uiPromptWaitTimeoutMs } : {}),
          ...(this.memoryBytes !== undefined ? { memoryBytes: this.memoryBytes } : {}),
          host: {
            log: (level, msg) => this.callbacks.log?.(manifest.id, level, msg),
            getConfig: (key) => {
              const domain = key.split('.')[0] ?? key;
              if (!guard.allows('configDomains', key) && !guard.allows('configDomains', domain)) {
                return undefined;
              }
              return this.callbacks.getConfig?.(manifest.id, key);
            },
            hostFsRead: async (pluginId, relPath) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'filesystem.read');
              if (this.callbacks.hostFsRead) {
                const raw = await this.callbacks.hostFsRead(pluginId, relPath);
                return redactLocalText(raw, this.callbacks.secretValuesProvider?.());
              }
              return this.defaultHostFsRead(relPath);
            },
            hostFsWrite: async (pluginId, relPath, content) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              if (effectiveTier !== 'trusted') {
                throw new PluginTierRefusalError(
                  `Plugin "${manifest.id}" requires "trusted" tier for "filesystem.write".`,
                  'filesystem.write',
                  'trusted',
                );
              }
              guard.enforce('runtime', 'filesystem.write');
              if (this.callbacks.hostFsWrite) {
                await this.callbacks.hostFsWrite(pluginId, relPath, content);
                return;
              }
              this.defaultHostFsWrite(relPath, content);
            },
            hostFsListDir: async (pluginId, relPath) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'filesystem.read');
              if (this.callbacks.hostFsListDir) {
                return this.callbacks.hostFsListDir(pluginId, relPath);
              }
              return this.defaultHostFsListDir(relPath);
            },
            hostFsExists: async (pluginId, relPath) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'filesystem.read');
              if (this.callbacks.hostFsExists) {
                return this.callbacks.hostFsExists(pluginId, relPath);
              }
              return this.defaultHostFsExists(relPath);
            },
            hostFetch: async (pluginId, url, init) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              if (effectiveTier !== 'trusted') {
                throw new PluginTierRefusalError(
                  `Plugin "${manifest.id}" requires "trusted" tier for "network.outbound".`,
                  'network.outbound',
                  'trusted',
                );
              }
              guard.enforce('runtime', 'network.outbound');
              if (this.callbacks.hostFetch) {
                const resp = await this.callbacks.hostFetch(pluginId, url, init);
                const extraSecrets = this.callbacks.secretValuesProvider?.();
                const safeHeaders: Record<string, string> = {};
                for (const [k, v] of Object.entries(resp.headers)) {
                  safeHeaders[k] = redactLocalText(v, extraSecrets);
                }
                return {
                  status: resp.status,
                  ok: resp.ok,
                  headers: safeHeaders,
                  text: redactLocalText(resp.text, extraSecrets),
                };
              }
              return this.defaultHostFetch(pluginId, url, init);
            },
            hostExec: async (pluginId, command, args, opts) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              if (effectiveTier !== 'trusted') {
                throw new PluginTierRefusalError(
                  `Plugin "${manifest.id}" requires "trusted" tier for "shell.exec".`,
                  'shell.exec',
                  'trusted',
                );
              }
              guard.enforce('runtime', 'shell.exec');
              if (this.callbacks.hostExec) {
                const root = this.getEffectiveWorkspaceRoot();
                const normalizedCwd = opts?.cwd
                  ? resolvePluginWorkspacePath(root, opts.cwd, true)
                  : root;
                this.checkHostExecNeverRun(pluginId, [command, ...(args ?? [])], normalizedCwd);
                const normalizedOpts: PluginHostExecOptions = {
                  ...(opts ?? {}),
                  cwd: normalizedCwd,
                };
                const res = await this.callbacks.hostExec(pluginId, command, args, normalizedOpts);
                const extraSecrets = this.callbacks.secretValuesProvider?.();
                return {
                  exitCode: res.exitCode,
                  stdout: redactLocalText(res.stdout, extraSecrets),
                  stderr: redactLocalText(res.stderr, extraSecrets),
                  timedOut: res.timedOut,
                };
              }
              return this.defaultHostExec(pluginId, guard, command, args, opts);
            },
            onToolRegistered: (tool) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.tool');
              guard.enforce('tools', tool.name);
              if (stagedTools.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum tool registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              if (!PLUGIN_TOOL_NAME_RE.test(tool.name)) {
                throw new Error(`Plugin "${manifest.id}" tool name "${tool.name}" must match ${PLUGIN_TOOL_NAME_RE.source}.`);
              }
              if (seenToolNames.has(tool.name)) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate tool "${tool.name}".`);
              }
              if (!RISK_CLASS_SET.has(tool.riskClass)) {
                throw new Error(`Plugin "${manifest.id}" tool "${tool.name}" declared invalid riskClass "${String(tool.riskClass)}".`);
              }
              const toolOwner = this.findToolOwner(tool.name, manifest.id);
              if (toolOwner) {
                throw new Error(`Tool "${tool.name}" is already registered by plugin "${toolOwner}".`);
              }
              seenToolNames.add(tool.name);
              const zodSchema = jsonSchemaToZod(tool.inputSchema);
              const boundedDesc = (tool.description || `Plugin tool "${tool.name}" from ${manifest.id}`).slice(0, MAX_PLUGIN_DESCRIPTION_CHARS);
              const reg: PluginRuntimeToolRegistration = {
                pluginId: manifest.id,
                name: tool.name,
                description: boundedDesc,
                riskClass: tool.riskClass,
                schema: tool.schema,
                inputSchema: tool.inputSchema,
                zodSchema,
                execute: async (args) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.tool');
                  guard.enforce('tools', tool.name);
                  return tool.execute(args);
                },
              };
              bridgedToolMap.set(tool, reg);
              stagedTools.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerTool?.(reg);
                } catch (err) {
                  bridgedToolMap.delete(tool);
                  seenToolNames.delete(reg.name);
                  const idx = stagedTools.indexOf(reg);
                  if (idx >= 0) stagedTools.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onToolUnregistered: (tool) => {
              const reg = bridgedToolMap.get(tool);
              if (!reg) return;
              bridgedToolMap.delete(tool);
              seenToolNames.delete(reg.name);
              const idx = stagedTools.indexOf(reg);
              if (idx >= 0) {
                stagedTools.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterTool?.(reg.name, manifest.id);
                  refreshCommittedStatus();
                }
              }
            },
            onCommandRegistered: (cmd) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.command');
              if (stagedCommands.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum command registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              const normalizedCmdName = normalizePluginCommandName(cmd.name);
              if (!normalizedCmdName) {
                throw new Error(
                  `Plugin "${manifest.id}" command name "${cmd.name}" is invalid: must match optional "/" followed by ${PLUGIN_COMMAND_NAME_RE.source}.`,
                );
              }
              const normalizedCmdKey = normalizedCmdName.toLowerCase();
              if (seenCommandNames.has(normalizedCmdKey)) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate command "${normalizedCmdName}".`);
              }
              const cmdOwner = this.findCommandOwner(normalizedCmdName, manifest.id);
              if (cmdOwner) {
                throw new Error(`Command "${normalizedCmdName}" is already registered by plugin "${cmdOwner}".`);
              }
              seenCommandNames.add(normalizedCmdKey);
              const reg: PluginRuntimeCommandRegistration = {
                pluginId: manifest.id,
                name: normalizedCmdName,
                description: cmd.description.slice(0, MAX_PLUGIN_DESCRIPTION_CHARS),
                execute: async (args, print, cmdCtx) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.command');
                  return cmd.execute(args, print, cmdCtx);
                },
              };
              bridgedCommandMap.set(cmd, reg);
              stagedCommands.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerCommand?.(reg);
                } catch (err) {
                  bridgedCommandMap.delete(cmd);
                  seenCommandNames.delete(normalizedCmdKey);
                  const idx = stagedCommands.indexOf(reg);
                  if (idx >= 0) stagedCommands.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onCommandUnregistered: (cmd) => {
              const reg = bridgedCommandMap.get(cmd);
              if (!reg) return;
              bridgedCommandMap.delete(cmd);
              seenCommandNames.delete(reg.name.toLowerCase());
              const idx = stagedCommands.indexOf(reg);
              if (idx >= 0) {
                stagedCommands.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterCommand?.(reg.name, manifest.id);
                  refreshCommittedStatus();
                }
              }
            },
            onHookRegistered: (hook) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.hook');
              guard.enforce('hooks', hook.pattern);
              if (stagedHooks.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum hook registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              if (hook.type !== 'callback' && effectiveTier !== 'trusted') {
                const safeHookType = String(hook.type).slice(0, 64);
                throw new PluginTierRefusalError(
                  `Hook type "${safeHookType}" from plugin "${manifest.id}" requires "trusted" tier.`,
                  `register.hook:${safeHookType}`,
                  'trusted',
                );
              }
              if (hook.type === 'command') {
                guard.enforce('runtime', 'shell.exec');
              }
              const reg: PluginRuntimeHookRegistration = {
                pluginId: manifest.id,
                pattern: hook.pattern,
                type: hook.type,
                ...(hook.command !== undefined ? { command: hook.command } : {}),
                ...(hook.prompt !== undefined ? { prompt: hook.prompt } : {}),
                ...(hook.match !== undefined ? { match: hook.match } : {}),
                ...(hook.timeoutMs !== undefined ? { timeoutMs: hook.timeoutMs } : {}),
                ...(hook.action !== undefined ? { action: hook.action } : {}),
                ...(hook.message !== undefined ? { message: hook.message } : {}),
                invoke: async (payload) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.hook');
                  guard.enforce('hooks', hook.pattern);
                  if (hook.type === 'command') {
                    guard.enforce('runtime', 'shell.exec');
                  }
                  const extraSecrets = this.callbacks.secretValuesProvider?.();
                  const safePayload = redactValue(payload, 'local', extraSecrets ? { secretValues: extraSecrets } : {});
                  return hook.invoke(safePayload);
                },
              };
              bridgedHookMap.set(hook, reg);
              stagedHooks.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerHook?.(reg);
                } catch (err) {
                  bridgedHookMap.delete(hook);
                  const idx = stagedHooks.indexOf(reg);
                  if (idx >= 0) stagedHooks.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onHookUnregistered: (hook) => {
              const reg = bridgedHookMap.get(hook);
              if (!reg) return;
              bridgedHookMap.delete(hook);
              const idx = stagedHooks.indexOf(reg);
              if (idx >= 0) {
                stagedHooks.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterHook?.(reg.pattern, manifest.id, reg);
                  refreshCommittedStatus();
                }
              }
            },
            onProviderRegistered: (name, config, bridgedProvider) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.provider');
              if (stagedProviders.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum provider registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              const providerErr = validatePluginProviderRegistration(manifest.id, effectiveTier, name, config);
              if (providerErr) {
                throw new Error(providerErr);
              }
              const normalizedProviderName = name.toLowerCase();
              if (seenProviderNames.has(normalizedProviderName)) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate provider "${name}".`);
              }
              const providerOwner = this.findProviderOwner(name, manifest.id);
              if (providerOwner) {
                throw new Error(`Provider "${name}" is already registered by plugin "${providerOwner}".`);
              }
              seenProviderNames.add(normalizedProviderName);
              const reg: PluginRuntimeProviderRegistration = {
                pluginId: manifest.id,
                trustTier: effectiveTier,
                name,
                baseURL: typeof config['baseURL'] === 'string' ? config['baseURL'] : '',
                models: Array.isArray(config['models']) ? [...(config['models'] as unknown[])] : [],
                config,
              };
              if (bridgedProvider) bridgedProviderMap.set(bridgedProvider, reg);
              stagedProviders.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerProvider?.(reg);
                } catch (err) {
                  if (bridgedProvider) bridgedProviderMap.delete(bridgedProvider);
                  seenProviderNames.delete(normalizedProviderName);
                  const idx = stagedProviders.indexOf(reg);
                  if (idx >= 0) stagedProviders.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onProviderUnregistered: (bridgedProvider) => {
              const lowerName = bridgedProvider.name.toLowerCase();
              const reg = bridgedProviderMap.get(bridgedProvider)
                ?? stagedProviders.find((p) => p.name.toLowerCase() === lowerName);
              if (!reg) return;
              bridgedProviderMap.delete(bridgedProvider);
              seenProviderNames.delete(reg.name.toLowerCase());
              const idx = stagedProviders.indexOf(reg);
              if (idx >= 0) {
                stagedProviders.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterProvider?.(reg.name, manifest.id);
                  refreshCommittedStatus();
                }
              }
            },
            onVirtualModelRegistered: (model) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.provider');
              if (stagedVirtualModels.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum virtual model registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              const vmErr = validatePluginVirtualModelRegistration(model.id, model.providerName, effectiveTier);
              if (vmErr) {
                throw new Error(vmErr);
              }
              const lowerModelKey = model.id.toLowerCase();
              const qualifiedModelKey = model.providerName ? `${model.providerName}/${model.id}`.toLowerCase() : undefined;
              if (
                seenVirtualModelIds.has(lowerModelKey)
                || (qualifiedModelKey !== undefined && seenVirtualModelIds.has(qualifiedModelKey))
              ) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate virtual model "${model.id}".`);
              }
              const vmOwner = this.findVirtualModelOwner(model.id, model.providerName, manifest.id);
              if (vmOwner) {
                throw new Error(`Virtual model "${model.id}" is already registered by plugin "${vmOwner}".`);
              }
              seenVirtualModelIds.add(lowerModelKey);
              if (qualifiedModelKey !== undefined) {
                seenVirtualModelIds.add(qualifiedModelKey);
              }
              const reg: PluginRuntimeVirtualModelRegistration = {
                pluginId: manifest.id,
                trustTier: effectiveTier,
                id: model.id,
                ...(model.displayName !== undefined ? { displayName: model.displayName } : {}),
                ...(model.description !== undefined ? { description: model.description } : {}),
                ...(model.providerName !== undefined ? { providerName: model.providerName } : {}),
                route: async (routeCtx) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.provider');
                  return model.route(routeCtx);
                },
              };
              bridgedVirtualModelMap.set(model, reg);
              stagedVirtualModels.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerVirtualModel?.(reg);
                } catch (err) {
                  bridgedVirtualModelMap.delete(model);
                  seenVirtualModelIds.delete(lowerModelKey);
                  if (qualifiedModelKey !== undefined) {
                    seenVirtualModelIds.delete(qualifiedModelKey);
                  }
                  const idx = stagedVirtualModels.indexOf(reg);
                  if (idx >= 0) stagedVirtualModels.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onVirtualModelUnregistered: (model) => {
              const reg = bridgedVirtualModelMap.get(model);
              if (!reg) return;
              bridgedVirtualModelMap.delete(model);
              seenVirtualModelIds.delete(reg.id.toLowerCase());
              if (reg.providerName) {
                seenVirtualModelIds.delete(`${reg.providerName}/${reg.id}`.toLowerCase());
              }
              const idx = stagedVirtualModels.indexOf(reg);
              if (idx >= 0) {
                stagedVirtualModels.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterVirtualModel?.(reg.id, manifest.id);
                  refreshCommittedStatus();
                }
              }
            },
            onGatewayMethodRegistered: (descriptor, handler, bridgedGw) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.gateway');
              if (stagedGatewayMethods.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum gateway method registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              const id = typeof descriptor['id'] === 'string' ? descriptor['id'] : String(descriptor['method'] ?? '');
              const method = typeof descriptor['method'] === 'string' ? descriptor['method'] : id;
              if (isInvalidSelectorIdentifier(id) || isInvalidSelectorIdentifier(method)) {
                throw new Error(`Plugin "${manifest.id}" gateway method "${id}" / "${method}" contains invalid selector characters.`);
              }
              if (
                seenGatewayIds.has(id)
                || seenGatewayMethods.has(id)
                || seenGatewayIds.has(method)
                || seenGatewayMethods.has(method)
              ) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate gateway method "${id}" (method "${method}").`);
              }
              const gwOwner = this.findGatewayMethodOwner(id, manifest.id) ?? this.findGatewayMethodOwner(method, manifest.id);
              if (gwOwner) {
                throw new Error(`Gateway method "${id}" (method "${method}") is already registered by plugin "${gwOwner}".`);
              }
              seenGatewayIds.add(id);
              seenGatewayMethods.add(method);
              const access = (descriptor['access'] as 'public' | 'authenticated' | 'operator' | 'internal') ?? 'authenticated';
              const transport = Array.isArray(descriptor['transport'])
                ? (descriptor['transport'] as ('internal' | 'http' | 'ws' | 'ipc')[])
                : (['internal'] as const);
              const reg: PluginRuntimeGatewayMethodRegistration = {
                pluginId: manifest.id,
                id,
                method,
                access,
                transport,
                descriptor,
                invoke: async (args) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.gateway');
                  return handler(args);
                },
              };
              if (bridgedGw) bridgedGatewayMap.set(bridgedGw, reg);
              stagedGatewayMethods.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerGatewayMethod?.(reg);
                } catch (err) {
                  if (bridgedGw) bridgedGatewayMap.delete(bridgedGw);
                  seenGatewayIds.delete(reg.id);
                  seenGatewayMethods.delete(reg.method);
                  const idx = stagedGatewayMethods.indexOf(reg);
                  if (idx >= 0) stagedGatewayMethods.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onGatewayMethodUnregistered: (bridgedGw) => {
              const reg = bridgedGatewayMap.get(bridgedGw)
                ?? stagedGatewayMethods.find((g) => g.id === bridgedGw.id);
              if (!reg) return;
              bridgedGatewayMap.delete(bridgedGw);
              seenGatewayIds.delete(reg.id);
              seenGatewayMethods.delete(reg.method);
              const idx = stagedGatewayMethods.indexOf(reg);
              if (idx >= 0) {
                stagedGatewayMethods.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterGatewayMethod?.(reg.id, manifest.id);
                  refreshCommittedStatus();
                }
              }
            },
            onChannelPluginRegistered: (channel) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.channel');
              if (stagedChannels.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum channel registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              if (isInvalidSelectorIdentifier(channel.id) || isInvalidSelectorIdentifier(channel.surface)) {
                throw new Error(`Plugin "${manifest.id}" channel "${channel.id}" / surface "${channel.surface}" contains invalid selector characters.`);
              }
              guard.enforce('channels', channel.id);
              guard.enforce('channels', channel.surface);
              const pathErr = validatePluginChannelWebhookPath(channel.webhookPath);
              if (pathErr) {
                throw new Error(pathErr);
              }
              const normalizedWebhookPath = channel.webhookPath.toLowerCase();
              if (seenChannelIds.has(channel.id)) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate channel "${channel.id}".`);
              }
              if (seenChannelWebhookPaths.has(normalizedWebhookPath)) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate channel webhookPath "${channel.webhookPath}".`);
              }
              const channelOwner = this.findChannelOwner(channel.id, channel.webhookPath, manifest.id);
              if (channelOwner) {
                throw new Error(`Channel "${channel.id}" (path "${channel.webhookPath}") is already registered by plugin "${channelOwner}".`);
              }
              seenChannelIds.add(channel.id);
              seenChannelWebhookPaths.add(normalizedWebhookPath);
              const reg: PluginRuntimeChannelRegistration = {
                pluginId: manifest.id,
                id: channel.id,
                surface: channel.surface,
                webhookPath: channel.webhookPath,
                handleWebhook: async (body, headers) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.channel');
                  guard.enforce('channels', channel.id);
                  guard.enforce('channels', channel.surface);
                  return channel.handleWebhook(body, headers);
                },
                ...(channel.send
                  ? {
                      send: async (message: unknown) => {
                        if (unloadState.unloaded) {
                          throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                        }
                        guard.enforce('runtime', 'register.channel');
                        guard.enforce('channels', channel.id);
                        guard.enforce('channels', channel.surface);
                        return channel.send!(message);
                      },
                    }
                  : {}),
              };
              bridgedChannelMap.set(channel, reg);
              stagedChannels.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerChannelPlugin?.(reg);
                } catch (err) {
                  bridgedChannelMap.delete(channel);
                  seenChannelIds.delete(reg.id);
                  seenChannelWebhookPaths.delete(normalizedWebhookPath);
                  const idx = stagedChannels.indexOf(reg);
                  if (idx >= 0) stagedChannels.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onChannelPluginUnregistered: (channel) => {
              const reg = bridgedChannelMap.get(channel)
                ?? stagedChannels.find((c) => c.id === channel.id);
              if (!reg) return;
              bridgedChannelMap.delete(channel);
              seenChannelIds.delete(reg.id);
              seenChannelWebhookPaths.delete(reg.webhookPath.toLowerCase());
              const idx = stagedChannels.indexOf(reg);
              if (idx >= 0) {
                stagedChannels.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterChannelPlugin?.(reg.id, manifest.id);
                  refreshCommittedStatus();
                }
              }
            },
            onPanelRegistered: (panel) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              guard.enforce('runtime', 'register.panel');
              if (stagedPanels.length >= MAX_PLUGIN_REGISTRATIONS_PER_SURFACE) {
                throw new Error(`Plugin "${manifest.id}" exceeded maximum panel registrations (${MAX_PLUGIN_REGISTRATIONS_PER_SURFACE}).`);
              }
              if (panel.id.length > MAX_PLUGIN_PANEL_ID_CHARS || isInvalidSelectorIdentifier(panel.id)) {
                throw new Error(`Plugin "${manifest.id}" panel id "${panel.id}" is invalid or exceeds maximum length (${MAX_PLUGIN_PANEL_ID_CHARS} chars).`);
              }
              const lowerPanelKey = panel.id.toLowerCase();
              if (seenPanelIds.has(lowerPanelKey)) {
                throw new Error(`Plugin "${manifest.id}" registered duplicate panel "${panel.id}".`);
              }
              const panelOwner = this.findPanelOwner(panel.id, manifest.id);
              if (panelOwner) {
                throw new Error(`Panel "${panel.id}" is already registered by plugin "${panelOwner}".`);
              }
              seenPanelIds.add(lowerPanelKey);
              const reg: PluginRuntimePanelRegistration = {
                pluginId: manifest.id,
                id: panel.id,
                title: panel.title.slice(0, MAX_PLUGIN_PANEL_TITLE_CHARS),
                hasActions: panel.hasActions,
                render: async (width, height) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.panel');
                  return panel.render(width, height);
                },
                renderStructured: async (width, height) => {
                  if (unloadState.unloaded) {
                    throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                  }
                  guard.enforce('runtime', 'register.panel');
                  return panel.renderStructured(width, height);
                },
                ...(panel.onAction
                  ? {
                      onAction: async (actionId: string, payload?: unknown) => {
                        if (unloadState.unloaded) {
                          throw new Error(`Plugin "${manifest.id}" is unloaded.`);
                        }
                        guard.enforce('runtime', 'register.panel');
                        return panel.onAction!(actionId, payload);
                      },
                    }
                  : {}),
              };
              bridgedPanelMap.set(panel, reg);
              stagedPanels.push(reg);
              if (activeCommitState.committed && !unloadState.unloaded) {
                try {
                  this.callbacks.registerPanel?.(reg);
                } catch (err) {
                  bridgedPanelMap.delete(panel);
                  seenPanelIds.delete(lowerPanelKey);
                  const idx = stagedPanels.indexOf(reg);
                  if (idx >= 0) stagedPanels.splice(idx, 1);
                  throw err;
                }
                refreshCommittedStatus();
              }
            },
            onPanelUnregistered: (panel) => {
              const reg = bridgedPanelMap.get(panel);
              if (!reg) return;
              bridgedPanelMap.delete(panel);
              seenPanelIds.delete(reg.id.toLowerCase());
              const idx = stagedPanels.indexOf(reg);
              if (idx >= 0) {
                stagedPanels.splice(idx, 1);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.unregisterPanel?.(reg.id, manifest.id);
                  refreshCommittedStatus();
                }
              }
            },
            onEventSubscribed: (eventName) => {
              if (unloadState.unloaded) {
                throw new Error(`Plugin "${manifest.id}" is unloaded.`);
              }
              if (eventName.length > MAX_PLUGIN_EVENT_NAME_CHARS) {
                throw new Error(`Event name exceeds maximum length (${MAX_PLUGIN_EVENT_NAME_CHARS} chars).`);
              }
              const subCheck = isPluginEventSubscriptionAllowed(eventName, effectiveTier, activeCapSet);
              if (!subCheck.allowed) {
                throw new Error(subCheck.reason ?? `Plugin "${manifest.id}" is not permitted to subscribe to "${eventName}".`);
              }
              const sub: PluginRuntimeEventSubscription = { pluginId: manifest.id, eventName };
              if (!stagedEventSubscriptions.some((s) => s.eventName === eventName)) {
                if (stagedEventSubscriptions.length >= MAX_PLUGIN_EVENT_SUBSCRIPTIONS) {
                  throw new Error(`Plugin "${manifest.id}" exceeded maximum event subscriptions (${MAX_PLUGIN_EVENT_SUBSCRIPTIONS}).`);
                }
                stagedEventSubscriptions.push(sub);
                if (activeCommitState.committed && !unloadState.unloaded) {
                  try {
                    this.callbacks.onEvent?.(sub);
                  } catch (err) {
                    const idx = stagedEventSubscriptions.indexOf(sub);
                    if (idx >= 0) stagedEventSubscriptions.splice(idx, 1);
                    throw err;
                  }
                  refreshCommittedStatus();
                }
              }
            },
            onEventUnsubscribed: (eventName) => {
              const idx = stagedEventSubscriptions.findIndex((s) => s.eventName === eventName);
              if (idx >= 0) {
                const [removed] = stagedEventSubscriptions.splice(idx, 1);
                if (removed && activeCommitState.committed && !unloadState.unloaded) {
                  this.callbacks.offEvent?.(eventName, manifest.id, removed);
                  refreshCommittedStatus();
                }
              }
            },
            reserveEventEmit: (eventName) => this.reservePluginEventEmit(manifest.id, eventName, effectiveTier),
            onEventEmitted: async (eventName, payload, meta) => {
              if (unloadState.unloaded) return;
              const emitRes = await this.emitEvent(eventName, payload, manifest.id, {
                ...(meta ?? {}),
                sourceTrustTier: effectiveTier,
                isSystemSource: false,
              });
              if (emitRes.dropped) {
                throw new Error(emitRes.reason ?? `Event "${eventName}" was dropped by event bus.`);
              }
            },
            ui: {
              notify: (message, level) => {
                if (unloadState.unloaded) return;
                this.callbacks.uiNotify?.({
                  pluginId: manifest.id,
                  kind: 'notify',
                  message,
                  ...(level !== undefined ? { level } : {}),
                });
              },
              setStatus: (key, text) => {
                if (unloadState.unloaded) return;
                this.callbacks.uiNotify?.({
                  pluginId: manifest.id,
                  kind: 'status',
                  key,
                  message: text,
                });
              },
              setWidget: (id, content) => {
                if (unloadState.unloaded) return;
                this.callbacks.uiNotify?.({
                  pluginId: manifest.id,
                  kind: 'widget',
                  key: id,
                  message: content,
                });
              },
              select: async (prompt, choices) => {
                if (unloadState.unloaded || !this.callbacks.uiPrompt) return undefined;
                const res = await this.callbacks.uiPrompt({
                  pluginId: manifest.id,
                  kind: 'select',
                  prompt,
                  choices,
                });
                return typeof res === 'string' ? res : undefined;
              },
              confirm: async (prompt) => {
                if (unloadState.unloaded || !this.callbacks.uiPrompt) return false;
                const res = await this.callbacks.uiPrompt({
                  pluginId: manifest.id,
                  kind: 'confirm',
                  prompt,
                });
                return Boolean(res);
              },
              input: async (prompt) => {
                if (unloadState.unloaded || !this.callbacks.uiPrompt) return undefined;
                const res = await this.callbacks.uiPrompt({
                  pluginId: manifest.id,
                  kind: 'input',
                  prompt,
                });
                return typeof res === 'string' ? res : undefined;
              },
            },
            onQuarantined: (reason) => {
              this.handlePluginQuarantined(manifest.id, unloadState, reason);
            },
          },
        });

        if (this.disposed || newInstance.disposed || unloadState.unloaded) {
          unloadState.unloaded = true;
          this.releasePluginEventReservations(manifest.id);
          newInstance.dispose();
          newInstance = undefined;
          if (this.disposed) break;
          throw new Error(`Plugin "${manifest.id}" was quarantined or disposed during activation.`);
        }

        // Check cross-plugin ownership before replacing prior instance and re-verify
        // synchronously after awaiting prior teardown (zero awaits before commit).
        const verifyStagedOwnership = (): void => {
          for (const tool of stagedTools) {
            const owner = this.findToolOwner(tool.name, manifest.id);
            if (owner) throw new Error(`Tool "${tool.name}" is already registered by plugin "${owner}".`);
          }
          for (const cmd of stagedCommands) {
            const owner = this.findCommandOwner(cmd.name, manifest.id);
            if (owner) throw new Error(`Command "${cmd.name}" is already registered by plugin "${owner}".`);
          }
          for (const provider of stagedProviders) {
            const owner = this.findProviderOwner(provider.name, manifest.id);
            if (owner) throw new Error(`Provider "${provider.name}" is already registered by plugin "${owner}".`);
          }
          for (const model of stagedVirtualModels) {
            const owner = this.findVirtualModelOwner(model.id, model.providerName, manifest.id);
            if (owner) throw new Error(`Virtual model "${model.id}" is already registered by plugin "${owner}".`);
          }
          for (const gw of stagedGatewayMethods) {
            const owner = this.findGatewayMethodOwner(gw.id, manifest.id) ?? this.findGatewayMethodOwner(gw.method, manifest.id);
            if (owner) throw new Error(`Gateway method "${gw.id}" (method "${gw.method}") is already registered by plugin "${owner}".`);
          }
          for (const ch of stagedChannels) {
            const owner = this.findChannelOwner(ch.id, ch.webhookPath, manifest.id);
            if (owner) throw new Error(`Channel "${ch.id}" (path "${ch.webhookPath}") is already registered by plugin "${owner}".`);
          }
          for (const panel of stagedPanels) {
            const owner = this.findPanelOwner(panel.id, manifest.id);
            if (owner) throw new Error(`Panel "${panel.id}" is already registered by plugin "${owner}".`);
          }
        };

        verifyStagedOwnership();

        // Atomic swap: tear down replaced prior instance, then publish live status (including
        // upgraded trustTier) BEFORE invoking commit callbacks so callbacks querying getStatus()
        // observe the exact live trustTier during initial load and reload.
        if (prior && this.activePlugins.has(manifest.id)) {
          await this.deactivateAndUnloadPlugin(manifest.id);
        }

        if (this.disposed || newInstance.disposed || unloadState.unloaded) {
          unloadState.unloaded = true;
          this.releasePluginEventReservations(manifest.id);
          newInstance.dispose();
          newInstance = undefined;
          if (this.disposed) break;
          throw new Error(`Plugin "${manifest.id}" was quarantined or disposed during activation.`);
        }

        // Synchronous post-await re-verification with zero awaits before commit.
        verifyStagedOwnership();

        const activeRecord: ActivePluginRecord = {
          id: manifest.id,
          displayName: manifest.name,
          version: manifest.version,
          trustTier: effectiveTier,
          fingerprint,
          guard,
          instance: newInstance,
          unloadState,
          tools: stagedTools,
          commands: stagedCommands,
          hooks: stagedHooks,
          providers: stagedProviders,
          virtualModels: stagedVirtualModels,
          gatewayMethods: stagedGatewayMethods,
          channels: stagedChannels,
          panels: stagedPanels,
          eventSubscriptions: stagedEventSubscriptions,
        };
        this.statuses.set(manifest.id, buildActivePluginStatus(activeRecord));

        const committedTools: PluginRuntimeToolRegistration[] = [];
        const committedCommands: PluginRuntimeCommandRegistration[] = [];
        const committedHooks: PluginRuntimeHookRegistration[] = [];
        const committedProviders: PluginRuntimeProviderRegistration[] = [];
        const committedVirtualModels: PluginRuntimeVirtualModelRegistration[] = [];
        const committedGatewayMethods: PluginRuntimeGatewayMethodRegistration[] = [];
        const committedChannels: PluginRuntimeChannelRegistration[] = [];
        const committedPanels: PluginRuntimePanelRegistration[] = [];
        const committedEvents: PluginRuntimeEventSubscription[] = [];
        try {
          for (const tool of stagedTools) {
            this.callbacks.registerTool?.(tool);
            committedTools.push(tool);
          }
          for (const cmd of stagedCommands) {
            this.callbacks.registerCommand?.(cmd);
            committedCommands.push(cmd);
          }
          for (const hook of stagedHooks) {
            this.callbacks.registerHook?.(hook);
            committedHooks.push(hook);
          }
          for (const provider of stagedProviders) {
            this.callbacks.registerProvider?.(provider);
            committedProviders.push(provider);
          }
          for (const model of stagedVirtualModels) {
            this.callbacks.registerVirtualModel?.(model);
            committedVirtualModels.push(model);
          }
          for (const gw of stagedGatewayMethods) {
            this.callbacks.registerGatewayMethod?.(gw);
            committedGatewayMethods.push(gw);
          }
          for (const ch of stagedChannels) {
            this.callbacks.registerChannelPlugin?.(ch);
            committedChannels.push(ch);
          }
          for (const panel of stagedPanels) {
            this.callbacks.registerPanel?.(panel);
            committedPanels.push(panel);
          }
          for (const sub of stagedEventSubscriptions) {
            this.callbacks.onEvent?.(sub);
            committedEvents.push(sub);
          }
          activeCommitState.committed = true;
        } catch (commitErr) {
          unloadState.unloaded = true;
          this.releasePluginEventReservations(manifest.id);
          for (const t of committedTools) {
            try { this.callbacks.unregisterTool?.(t.name, manifest.id); } catch { /* ignore */ }
          }
          for (const c of committedCommands) {
            try { this.callbacks.unregisterCommand?.(c.name, manifest.id); } catch { /* ignore */ }
          }
          for (const h of committedHooks) {
            try { this.callbacks.unregisterHook?.(h.pattern, manifest.id, h); } catch { /* ignore */ }
          }
          for (const p of committedProviders) {
            try { this.callbacks.unregisterProvider?.(p.name, manifest.id); } catch { /* ignore */ }
          }
          for (const m of committedVirtualModels) {
            try { this.callbacks.unregisterVirtualModel?.(m.id, manifest.id); } catch { /* ignore */ }
          }
          for (const g of committedGatewayMethods) {
            try { this.callbacks.unregisterGatewayMethod?.(g.id, manifest.id); } catch { /* ignore */ }
          }
          for (const ch of committedChannels) {
            try { this.callbacks.unregisterChannelPlugin?.(ch.id, manifest.id); } catch { /* ignore */ }
          }
          for (const panel of committedPanels) {
            try { this.callbacks.unregisterPanel?.(panel.id, manifest.id); } catch { /* ignore */ }
          }
          for (const sub of committedEvents) {
            try { this.callbacks.offEvent?.(sub.eventName, manifest.id, sub); } catch { /* ignore */ }
          }
          throw commitErr;
        }

        this.activePlugins.set(manifest.id, activeRecord);
        this.statuses.set(manifest.id, buildActivePluginStatus(activeRecord));
      } catch (err) {
        if (newInstance) {
          try { newInstance.dispose(); } catch { /* ignore */ }
        }
        if (!this.activePlugins.has(manifest.id)) {
          this.releasePluginEventReservations(manifest.id);
        }
        if (this.disposed) break;
        const errMsg = err instanceof Error ? err.message : String(err);
        if (prior && !downgraded && this.activePlugins.has(manifest.id)) {
          this.statuses.set(
            manifest.id,
            buildActivePluginStatus(prior, {
              state: 'error',
              reason: `Reload failed (previous version preserved): ${errMsg}`,
            }),
          );
        } else {
          this.statuses.set(
            manifest.id,
            buildInactivePluginStatus({
              id: manifest.id,
              displayName: manifest.name,
              version: manifest.version,
              trustTier: effectiveTier,
              state: 'error',
              reason: errMsg,
            }),
          );
        }
      }
    }

    // 4. Reload non-plugin bundles (skill, hook-pack, policy-pack)
    if (this.disposed) {
      return this.getStatus();
    }
    await this.bundleLoader.reload();

    return this.getStatus();
  }
}
