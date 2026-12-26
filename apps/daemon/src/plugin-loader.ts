import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HookRunWatcher, PluginLog, RiskClass } from '@goodvibes/contracts';
import { doneOrAborted, inferProviderFamily } from '@goodvibes/driver-core';
import {
  BUILTIN_PROVIDERS,
  isUnresolvedSecretRef,
  type NativeProviderEndpoint,
  type NativeProviderKind,
} from '@goodvibes/driver-native';
import type { PluginKvStore } from '@goodvibes/kernel';
import type { SkillRegistry } from '@goodvibes/mod-skills';
import type { PolicyGate, PolicyPackRule } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { writeFileAtomic } from '@goodvibes/sandbox';
import {
  BARE_BEDROCK_MODEL_ID_RE,
  clampPluginToolRiskClass,
  containsSecretReference,
  DEFAULT_UI_PROMPT_TIMEOUT_MS,
  getActivePluginWorkspaceRoot,
  isPluginEventSubscriptionAllowed,
  isPluginHookStage,
  MAX_UI_PROMPT_WAIT_MS,
  normalizePluginCommandName,
  normalizePluginWorkspaceRoot,
  PLUGIN_CHANNEL_WEBHOOK_PREFIX,
  PLUGIN_PROVIDER_NAME_RE,
  PluginRuntimeHost,
  readRegularFileNoFollow,
  RESERVED_BUILTIN_MODEL_PREFIXES,
  RESERVED_BUILTIN_PROVIDER_IDS,
  runWithPluginWorkspaceRoot,
  validatePluginVirtualModelRegistration,
  type ActivatedHookPackBundle,
  type ActivatedPolicyPackBundle,
  type ActivatedSkillBundle,
  type CoreToolDefinition,
  type JsonSchemaObject,
  type PluginCapability,
  type PluginCommandInvokeContext,
  type PluginCommandInvokeResult,
  type PluginEventEmitResult,
  type PluginHookRunResult,
  type PluginHookStage,
  type PluginPanelActionResult,
  type PluginPanelRenderResult,
  type PluginPanelSlot,
  type PluginRuntimeChannelRegistration,
  type PluginRuntimeCommandRegistration,
  type PluginRuntimeEventSubscription,
  type PluginRuntimeGatewayMethodRegistration,
  type PluginRuntimeHookRegistration,
  type PluginRuntimePanelRegistration,
  type PluginRuntimeProviderRegistration,
  type PluginRuntimeStatus,
  type PluginRuntimeToolRegistration,
  type PluginRuntimeUiNotification,
  type PluginRuntimeUiPromptRequest,
  type PluginRuntimeVirtualModelRegistration,
  type PluginTrustTier,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import { pluginStateSentence, unrefTimer } from '@goodvibes/contracts';
import { PanelTables } from './panel-tables.ts';
import { PluginLogs } from './plugin-logs.ts';

export interface DaemonPluginCommand {
  readonly pluginId: string;
  readonly name: string;
  readonly description: string;
  execute(
    args: string,
    print: (line: string) => void,
    cmdCtx?: PluginCommandInvokeContext,
  ): Promise<unknown>;
}

// Non-plugin-name sentinel (disallowed by PLUGIN_NAME_RE `/^[a-z0-9][a-z0-9-]*$/`) so a user plugin
// named `'daemon'` can never spoof system emissions or suppress `onPluginEvent` observer callbacks.
const DAEMON_SYSTEM_EVENT_SOURCE = '__daemon__';

// First-party opt-in module & core tool names reserved against third-party plugin squatting,
// even when the owning opt-in module has not been enabled yet.
const RESERVED_FIRST_PARTY_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Core built-in tools
  'read',
  'write',
  'edit',
  'bash',
  'exec',
  'bg_exec',
  'glob',
  'grep',
  'ls',
  'web_fetch',
  'web_search',
  'codebase_search',
  'repl',
  'codemode',
  'subagent',
  'task',
  'todo_write',
  'ask_user',
  'git_status',
  'git_diff',
  'git_commit',
  'git_log',
  'git_branch',
  'git_push',
  'git_pull',
  // Opt-in first-party module tools
  'azdo_prs',
  'azdo_work_items',
  'bitbucket_checks',
  'bitbucket_issues',
  'bitbucket_prs',
  'bookmarks_save',
  'bookmarks_search',
  'browser_act',
  'browser_click',
  'browser_dialog',
  'browser_history_read',
  'browser_navigate',
  'browser_open',
  'browser_snapshot',
  'browser_type',
  'calendar_list',
  'calendar_range',
  'calendar_upsert',
  'channel_send',
  'cloudflare_tunnels',
  'contract_change',
  'contract_list',
  'contract_verify_citations',
  'email_list',
  'email_open_attachment',
  'email_read',
  'email_save_attachment',
  'email_send',
  'forgejo_prs',
  'gitlab_mrs',
  'ha_call_service',
  'ha_list_states',
  'jira_issues',
  'knowledge_alias_resolve',
  'knowledge_search',
  'knowledge_work_plan_commit',
  'linear_issues',
  'linear_teams',
  'memory_save',
  'memory_search',
  'occasions_save',
  'occasions_upcoming',
  'payments_addresses_list',
  'payments_checkout_reprice',
  'payments_checkout_verify',
  'payments_profiles_list',
  'payments_window_fill_card',
  'payments_window_open',
  'payments_window_status',
  'payments_window_submit_order',
  'schedules_create',
  'schedules_delete',
  'schedules_list',
  'schedules_toggle',
  'skills_list',
  'skills_read',
  'ssh_exec',
  'ssh_hosts',
  'tailscale_status',
  'workflows_delete',
  'workflows_list',
  'workflows_run',
]);

function extractModelNamespacePrefix(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const slashIdx = trimmed.indexOf('/');
  if (slashIdx > 0) return trimmed.slice(0, slashIdx).toLowerCase();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) return trimmed.slice(0, colonIdx).toLowerCase();
  return undefined;
}

function normalizePromptTargetPluginId(pluginId: string | undefined): string | undefined {
  if (pluginId === undefined) return undefined;
  const colonIdx = pluginId.indexOf(':');
  if (colonIdx > 0) {
    const prefix = pluginId.slice(0, colonIdx);
    const rest = pluginId.slice(colonIdx + 1);
    if (prefix === 'plugin' && rest.length > 0) return rest;
    if ((prefix === 'skill' || prefix === 'hook-pack' || prefix === 'policy-pack') && rest.length > 0) {
      return '';
    }
  }
  return pluginId;
}

export interface DaemonPluginSurfacesSnapshot {
  readonly activeVmCount: number;
  readonly providers: readonly { readonly pluginId: string; readonly name: string; readonly baseURL: string; readonly modelCount: number }[];
  readonly virtualModels: readonly { readonly pluginId: string; readonly id: string; readonly displayName?: string | undefined; readonly providerName?: string | undefined }[];
  readonly gatewayMethods: readonly { readonly pluginId: string; readonly id: string; readonly method: string; readonly access: string }[];
  readonly channels: readonly { readonly pluginId: string; readonly id: string; readonly surface: string; readonly webhookPath: string }[];
  readonly panels: readonly {
    readonly pluginId: string;
    readonly id: string;
    readonly title: string;
    readonly slot?: PluginPanelSlot | undefined;
    readonly description?: string | undefined;
    readonly hasActions: boolean;
  }[];
  readonly events: readonly { readonly pluginId: string; readonly eventName: string }[];
  readonly uiNotifications: readonly PluginRuntimeUiNotification[];
  readonly skillBundles: readonly { readonly id: string; readonly trustTier: string; readonly skillCount: number }[];
  readonly hookPackBundles: readonly { readonly id: string; readonly trustTier: string; readonly hookCount: number }[];
  readonly policyPackBundles: readonly { readonly id: string; readonly trustTier: string; readonly ruleCount: number }[];
}

export type DaemonPluginUiPromptEvent = PluginRuntimeUiPromptRequest & {
  readonly promptId: string;
};

const BLOCKED_MODULE_HTTP_ROUTE_HEADERS: ReadonlySet<string> = new Set([
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-forwarded-authorization',
  'sec-websocket-protocol',
]);

/**
 * Strip daemon-internal session/auth headers (`cookie`, `set-cookie`, `x-goodvibes-*`,
 * `cf-access-*`, etc.) before dispatching first-party module HTTP routes WITHOUT redacting
 * inbound webhook signature/token headers (e.g. `X-Gitlab-Token`) against vault secrets.
 * For authenticated module routes (`stripAuthorization: true`), also strips `authorization`
 * since the daemon has already authenticated the caller and exposed `req.principal`.
 */
export function sanitizeModuleHttpRouteHeaders(
  headers: Readonly<Record<string, string>>,
  opts?: { readonly stripAuthorization?: boolean | undefined },
): Record<string, string> {
  const out: Record<string, string> = {};
  const stripAuth = opts?.stripAuthorization === true;
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase().trim();
    if (!key) continue;
    if (
      BLOCKED_MODULE_HTTP_ROUTE_HEADERS.has(key)
      || (stripAuth && key === 'authorization')
      || key.startsWith('x-goodvibes-')
      || key.startsWith('cf-access-')
    ) {
      continue;
    }
    if (typeof rawVal !== 'string') continue;
    out[key] = rawVal;
  }
  return out;
}

const BLOCKED_PLUGIN_WEBHOOK_HEADERS: ReadonlySet<string> = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-forwarded-authorization',
  'sec-websocket-protocol',
]);

/**
 * Strip sensitive daemon auth/session headers (`cookie`, `authorization`, `x-goodvibes-*`,
 * `cf-access-*`, etc.) before forwarding HTTP headers to third-party QuickJS plugin channel
 * webhook handlers.
 */
export function sanitizePluginChannelWebhookHeaders(
  headers: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.toLowerCase().trim();
    if (!key) continue;
    if (
      BLOCKED_PLUGIN_WEBHOOK_HEADERS.has(key)
      || key.startsWith('x-goodvibes-')
      || key.startsWith('cf-access-')
    ) {
      continue;
    }
    if (typeof rawVal !== 'string') continue;
    out[key] = rawVal;
  }
  return out;
}

export interface DaemonPluginHostOptions {
  readonly dataDir: string;
  readonly tools: ToolRegistry;
  readonly allowThirdPartyPlugins: boolean;
  readonly allowedPlugins?: readonly string[] | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly getWorkspaceRoot?: (() => string | undefined) | undefined;
  readonly resolveSessionWorkspaceRoot?: ((sessionId: string) => string | undefined) | undefined;
  readonly resolveProjectWorkspaceRoot?: ((projectId: string) => string | undefined) | undefined;
  /** The folders attached to a session besides its own; the paths in the rules of packs count from each. */
  readonly attachedFoldersOf?: ((sessionId: string) => readonly string[]) | undefined;
  readonly allowUnverifiedTrusted?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly memoryBytes?: number | undefined;
  readonly getSkillsRegistry?: (() => SkillRegistry | null) | undefined;
  readonly getPolicyGate?: (() => PolicyGate | null) | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly readSetting?: ((key: string) => unknown) | undefined;
  /** A plugin that was shown as being loaded has come up or has been turned away. */
  readonly onPluginSettled?: ((pluginId: string) => void) | undefined;
  /** A plugin that ran doesn't run any more: it was unloaded, blocked or removed. */
  readonly onPluginEnded?: ((pluginId: string) => void) | undefined;
  /** A plugin wrote to its log for the first time since the log was read. */
  readonly onNewLogLine?: ((pluginId: string) => void) | undefined;
  readonly onHookRun?: HookRunWatcher | undefined;
  readonly onUiNotify?: ((notification: PluginRuntimeUiNotification) => void) | undefined;
  readonly onUiPrompt?: ((prompt: DaemonPluginUiPromptEvent) => void) | undefined;
  readonly uiPromptTimeoutMs?: number | undefined;
  readonly onPluginEvent?: ((eventName: string, payload: unknown, sourcePluginId: string) => void) | undefined;
  /** Persistent SQLite-backed KV store for plugin `api.storage.*`. */
  readonly storage?: PluginKvStore | undefined;
  /** Opt-in live file-watch hot reload for local dev plugins (default `false`). */
  readonly devHotReload?: boolean | undefined;
  /** Debounce interval for opt-in dev plugin hot reload (default `250` ms). */
  readonly devHotReloadDebounceMs?: number | undefined;
  /** Invoked whenever opt-in dev hot reload finishes reloading plugins. */
  readonly onHotReloaded?: ((changedPluginIds: readonly string[], statuses: readonly PluginRuntimeStatus[]) => void) | undefined;
  /** Active GoodVibes daemon semver used to enforce manifest `minRuntimeVersion`. */
  readonly runtimeVersion?: string | undefined;
}

/** What the `action` of a policy pack's rule means; a rule without one stops the call. */
const PACK_RULE_ACTIONS: ReadonlyMap<string, PolicyPackRule['action']> = new Map([
  ['deny', 'deny'],
  ['block', 'deny'],
  ['ask', 'ask'],
  ['warn', 'warn'],
  ['allow', 'allow'],
]);

const MAX_RETAINED_UI_NOTIFICATIONS = 100;
const MAX_PENDING_UI_PROMPTS_PER_PLUGIN = 4;
const MAX_PENDING_UI_PROMPTS_GLOBAL = 32;

const RESERVED_PROVIDER_IDS: ReadonlySet<string> = new Set([
  ...RESERVED_BUILTIN_PROVIDER_IDS,
  ...BUILTIN_PROVIDERS.map((p) => p.id.toLowerCase()),
]);

const BUILTIN_DEFAULT_MODEL_IDS: ReadonlySet<string> = new Set(
  BUILTIN_PROVIDERS.flatMap((p) => {
    const pid = p.id.toLowerCase();
    const pidPrefix = `${pid}/`;
    return p.defaultModels.flatMap((m) => {
      const mLower = m.toLowerCase();
      const bare = mLower.startsWith(pidPrefix) ? mLower.slice(pidPrefix.length) : mLower;
      const qualified = mLower.startsWith(pidPrefix) ? mLower : `${pid}/${mLower}`;
      return [bare, qualified, mLower];
    });
  }),
);

const MODEL_TAG_SUFFIX_RE = /^(?:latest|free|beta|alpha|preview|thinking|reasoning|instruct|chat|base|\d+(?:\.\d+)?[bm](?:[-_].*)?|\d+)$/i;

function matchesBuiltinBareModelPrefix(bareLower: string): boolean {
  if (BARE_BEDROCK_MODEL_ID_RE.test(bareLower)) return true;
  for (const prefix of RESERVED_BUILTIN_MODEL_PREFIXES) {
    if (prefix === 'o1' || prefix === 'o3' || prefix === 'o4') {
      if (
        bareLower === prefix
        || bareLower.startsWith(`${prefix}-`)
        || bareLower.startsWith(`${prefix}.`)
        || bareLower.startsWith(`${prefix}_`)
      ) {
        return true;
      }
    } else if (bareLower.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

interface PersistedSkillBundleState {
  readonly ownedSkillIdsByBundle: Record<string, string[]>;
  readonly pendingDeleteSkillIds: string[];
}

function normalizePluginToolSchema(raw: Record<string, unknown>): JsonSchemaObject {
  const propsRaw = raw['properties'];
  const properties =
    propsRaw && typeof propsRaw === 'object' && !Array.isArray(propsRaw)
      ? (propsRaw as Record<string, unknown>)
      : {};
  const reqRaw = raw['required'];
  const required = Array.isArray(reqRaw)
    ? reqRaw.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : undefined;
  return {
    type: 'object',
    properties,
    ...(required && required.length > 0 ? { required } : {}),
    additionalProperties: typeof raw['additionalProperties'] === 'boolean' ? raw['additionalProperties'] : true,
  };
}

function formatPluginToolOutput(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

/** The page of its own that a panel has, and the plugin's style sheet for it. */
export interface PanelPage {
  readonly html: string;
  readonly styleSheet?: string | undefined;
}

function pageOf({ structured, styleSheet }: PluginPanelRenderResult): PanelPage | undefined {
  const html = structured?.uiHtml;
  return html?.trim() ? { html, ...(styleSheet !== undefined ? { styleSheet } : {}) } : undefined;
}

/**
 * Daemon-level host bridging `PluginRuntimeHost` (QuickJS-WASM sandboxed third-party plugins
 * and non-plugin skill/hook-pack/policy-pack bundles) into `ToolRegistry`, inspectable daemon
 * registries for all 10 plugin surfaces, standalone 9-stage lifecycle hooks, and real WASM VM disposal.
 */
export class DaemonPluginHost {
  private host: PluginRuntimeHost;
  private readonly hostOptions: DaemonPluginHostOptions;
  private readonly tools: ToolRegistry;
  private readonly getSkillsRegistry?: (() => SkillRegistry | null) | undefined;
  private readonly getPolicyGate?: (() => PolicyGate | null) | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  private readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  private readonly onUiNotify?: ((notification: PluginRuntimeUiNotification) => void) | undefined;
  private readonly onUiPrompt?: ((prompt: DaemonPluginUiPromptEvent) => void) | undefined;
  private readonly uiPromptTimeoutMs: number;
  private readonly onPluginEvent?: ((eventName: string, payload: unknown, sourcePluginId: string) => void) | undefined;

  private readonly toolOwners = new Map<string, { readonly pluginId: string; readonly def: CoreToolDefinition }>();
  private readonly toolsByPlugin = new Map<string, Set<string>>();
  private readonly commands = new Map<string, DaemonPluginCommand>();
  private readonly commandsByPlugin = new Map<string, Set<string>>();
  private readonly hooksByPlugin = new Map<string, Set<PluginRuntimeHookRegistration>>();
  private readonly providers = new Map<string, PluginRuntimeProviderRegistration>();
  private readonly virtualModels = new Map<string, PluginRuntimeVirtualModelRegistration>();
  private readonly gatewayMethods = new Map<string, PluginRuntimeGatewayMethodRegistration>();
  private readonly channelPlugins = new Map<string, PluginRuntimeChannelRegistration>();
  private readonly panels = new Map<string, PluginRuntimePanelRegistration>();
  /** Pages of panels that were made and not fetched yet. */
  private readonly madePages = new Map<string, PanelPage>();
  /** By plugin, of those whose panels have made a page. */
  private readonly styleSheets = new Map<string, string>();
  readonly panelTables = new PanelTables();
  private readonly eventSubscriptions = new Map<string, Set<PluginRuntimeEventSubscription>>();
  private readonly uiNotifications: PluginRuntimeUiNotification[] = [];
  private readonly pendingUiPrompts = new Map<string, {
    readonly request: DaemonPluginUiPromptEvent;
    readonly resolve: (value: string | boolean | undefined) => void;
    readonly reject: (err: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly activatedSkillBundles = new Map<string, ActivatedSkillBundle>();
  private readonly skillBundleSkillIds = new Map<string, string[]>();
  private readonly pendingDeletedSkillIds = new Set<string>();
  private readonly skillBundleStatePath: string;
  private readonly activatedHookPackBundles = new Map<string, ActivatedHookPackBundle>();
  private readonly activatedPolicyPackBundles = new Map<string, ActivatedPolicyPackBundle>();
  private readonly logs: PluginLogs;
  private pendingOp: Promise<void> = Promise.resolve();
  private loading: Promise<unknown> | undefined;
  /** Of the next plugin that has come up, failed or was unloaded. */
  private oneSettled = Promise.withResolvers<void>();
  private disposed = false;

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.pendingOp.then(fn);
    this.pendingOp = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  constructor(options: DaemonPluginHostOptions) {
    this.hostOptions = options;
    this.tools = options.tools;
    this.getSkillsRegistry = options.getSkillsRegistry;
    this.getPolicyGate = options.getPolicyGate;
    this.secretResolver = options.secretResolver;
    this.secretValuesProvider = options.secretValuesProvider;
    this.logs = new PluginLogs(options.dataDir, options.onNewLogLine);
    this.onUiNotify = options.onUiNotify;
    this.onUiPrompt = options.onUiPrompt;
    this.uiPromptTimeoutMs = Math.max(100, Math.min(300_000, Math.floor(options.uiPromptTimeoutMs ?? DEFAULT_UI_PROMPT_TIMEOUT_MS)));
    this.onPluginEvent = options.onPluginEvent;
    this.skillBundleStatePath = join(options.dataDir, 'plugin-skill-bundles.json');
    this.loadPersistedSkillBundleState();
    this.host = this.createRuntimeHost();
  }

  private loadPersistedSkillBundleState(): void {
    try {
      if (!existsSync(this.skillBundleStatePath)) return;
      const rawBytes = readRegularFileNoFollow(this.skillBundleStatePath, 1024 * 1024);
      const parsedRaw: unknown = JSON.parse(rawBytes.toString('utf8'));
      if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) return;
      const parsed = parsedRaw as Partial<PersistedSkillBundleState>;
      if (
        parsed.ownedSkillIdsByBundle
        && typeof parsed.ownedSkillIdsByBundle === 'object'
        && !Array.isArray(parsed.ownedSkillIdsByBundle)
      ) {
        for (const [bundleId, ids] of Object.entries(parsed.ownedSkillIdsByBundle)) {
          if (Array.isArray(ids)) {
            const clean = ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
            if (clean.length > 0) this.skillBundleSkillIds.set(bundleId, clean);
          }
        }
      }
      if (Array.isArray(parsed.pendingDeleteSkillIds)) {
        for (const id of parsed.pendingDeleteSkillIds) {
          if (typeof id === 'string' && id.trim().length > 0) this.pendingDeletedSkillIds.add(id);
        }
      }
    } catch {
      // Ignore corrupt/missing/symlink persisted state file
    }
  }

  private persistSkillBundleState(): void {
    try {
      const ownedSkillIdsByBundle: Record<string, string[]> = {};
      for (const [bundleId, ids] of this.skillBundleSkillIds.entries()) {
        if (ids.length > 0) ownedSkillIdsByBundle[bundleId] = [...ids];
      }
      const payload: PersistedSkillBundleState = {
        ownedSkillIdsByBundle,
        pendingDeleteSkillIds: [...this.pendingDeletedSkillIds],
      };
      writeFileAtomic(this.skillBundleStatePath, JSON.stringify(payload, null, 2), {
        mode: 0o600,
        ensurePrivateParent: true,
      });
    } catch {
      // Best-effort persistence (e.g., ephemeral/read-only test dataDir)
    }
  }

  private getPluginTrustTier(pluginId: string): PluginTrustTier {
    const st = this.host.getStatus().find((s) => s.kind === 'plugin' && s.id === pluginId);
    return st?.trustTier ?? 'limited';
  }

  get allowUnverifiedTrusted(): boolean {
    return this.hostOptions.allowUnverifiedTrusted === true;
  }

  private isOsContainmentRequired(): boolean {
    const opt = this.hostOptions.requireOsContainment;
    if (typeof opt === 'function') {
      return Boolean(opt()) || Boolean(this.getPolicyGate?.()?.requiresOsContainment());
    }
    if (typeof opt === 'boolean') {
      return opt || Boolean(this.getPolicyGate?.()?.requiresOsContainment());
    }
    return Boolean(this.getPolicyGate?.()?.requiresOsContainment());
  }

  private cancelPendingPromptsForPlugin(pluginId?: string, reason?: string): void {
    const targetPluginId = normalizePromptTargetPluginId(pluginId);
    for (const [promptId, pending] of [...this.pendingUiPrompts.entries()]) {
      if (targetPluginId !== undefined && pending.request.pluginId !== targetPluginId) continue;
      clearTimeout(pending.timer);
      this.pendingUiPrompts.delete(promptId);
      const errMsg = reason
        ? `Plugin "${pending.request.pluginId}" UI prompt cancelled: ${reason}`
        : `Plugin "${pending.request.pluginId}" was stopped before its question was answered.`;
      try {
        pending.reject(new Error(errMsg));
      } catch {
        // ignore
      }
    }
  }

  private getOperatorCustomProviderIds(): ReadonlySet<string> {
    const providersPath = join(this.hostOptions.dataDir, 'providers.json');
    if (!existsSync(providersPath)) return new Set();
    try {
      const raw = readRegularFileNoFollow(providersPath, 512 * 1024).toString('utf8');
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { readonly providers?: unknown }).providers)
          ? (parsed as { readonly providers: readonly unknown[] }).providers
          : []);
      const ids = new Set<string>();
      for (const item of list) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const r = item as Record<string, unknown>;
        const id = typeof r['id'] === 'string' ? r['id'].trim().toLowerCase() : '';
        const baseUrl =
          typeof r['defaultBaseUrl'] === 'string'
            ? r['defaultBaseUrl'].trim()
            : typeof r['baseUrl'] === 'string'
              ? r['baseUrl'].trim()
              : '';
        if (!id || !baseUrl || id === 'multi' || RESERVED_PROVIDER_IDS.has(id) || /[\\/\s]/.test(id)) {
          continue;
        }
        ids.add(id);
      }
      return ids;
    } catch {
      return new Set();
    }
  }

  /** Number of currently live QuickJS WASM plugin VMs. */
  get activeVmCount(): number {
    return this.disposed ? 0 : this.host.activeVmCount;
  }

  private resolveWorkspaceRootForSession(sessionId?: string): string | undefined {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return undefined;
    try {
      return normalizePluginWorkspaceRoot(this.hostOptions.resolveSessionWorkspaceRoot?.(sessionId.trim()));
    } catch {
      return undefined;
    }
  }

  private resolveWorkspaceRootForProject(projectId?: string): string | undefined {
    if (typeof projectId !== 'string' || projectId.trim().length === 0) return undefined;
    try {
      return normalizePluginWorkspaceRoot(this.hostOptions.resolveProjectWorkspaceRoot?.(projectId.trim()));
    } catch {
      return undefined;
    }
  }

  private resolveWorkspaceRootFromTrustedHint(hint?: {
    readonly workspaceRoot?: string | undefined;
    readonly cwd?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly projectId?: string | undefined;
  }): string | undefined {
    if (!hint) return undefined;
    return (
      normalizePluginWorkspaceRoot(hint.cwd ?? hint.workspaceRoot)
      ?? this.resolveWorkspaceRootForSession(hint.sessionId)
      ?? this.resolveWorkspaceRootForProject(hint.projectId)
    );
  }

  /**
   * Resolve a workspace root strictly from registered daemon `sessionId` / `projectId`
   * identifiers inside untrusted RPC payloads (never trusts raw filesystem path strings).
   */
  private resolveWorkspaceRootFromIdentifiers(raw: unknown): string | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    if (typeof rec['sessionId'] === 'string') {
      const fromSess = this.resolveWorkspaceRootForSession(rec['sessionId']);
      if (fromSess !== undefined) return fromSess;
    }
    if (typeof rec['projectId'] === 'string') {
      const fromProj = this.resolveWorkspaceRootForProject(rec['projectId']);
      if (fromProj !== undefined) return fromProj;
    }
    return undefined;
  }

  private resolveWorkspaceRootFromEventPayload(raw: unknown): string | undefined {
    const inspectObj = (obj: unknown): string | undefined => {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
      const rec = obj as Record<string, unknown>;
      const direct = normalizePluginWorkspaceRoot(
        typeof rec['cwd'] === 'string'
          ? rec['cwd']
          : typeof rec['workspaceRoot'] === 'string'
            ? rec['workspaceRoot']
            : undefined,
      );
      if (direct !== undefined) return direct;
      if (typeof rec['sessionId'] === 'string') {
        const fromSess = this.resolveWorkspaceRootForSession(rec['sessionId']);
        if (fromSess !== undefined) return fromSess;
      }
      const sess = rec['session'];
      if (sess && typeof sess === 'object' && !Array.isArray(sess)) {
        const sessRec = sess as Record<string, unknown>;
        if (typeof sessRec['worktreePath'] === 'string') {
          const wt = normalizePluginWorkspaceRoot(sessRec['worktreePath']);
          if (wt !== undefined) return wt;
        }
        if (typeof sessRec['id'] === 'string') {
          const fromSessId = this.resolveWorkspaceRootForSession(sessRec['id']);
          if (fromSessId !== undefined) return fromSessId;
        }
        if (typeof sessRec['projectId'] === 'string') {
          const fromSessProj = this.resolveWorkspaceRootForProject(sessRec['projectId']);
          if (fromSessProj !== undefined) return fromSessProj;
        }
      }
      if (typeof rec['projectId'] === 'string') {
        const fromProj = this.resolveWorkspaceRootForProject(rec['projectId']);
        if (fromProj !== undefined) return fromProj;
      }
      const proj = rec['project'];
      if (proj && typeof proj === 'object' && !Array.isArray(proj)) {
        const projRec = proj as Record<string, unknown>;
        if (typeof projRec['path'] === 'string') {
          const p = normalizePluginWorkspaceRoot(projRec['path']);
          if (p !== undefined) return p;
        }
        if (typeof projRec['id'] === 'string') {
          const fromProjId = this.resolveWorkspaceRootForProject(projRec['id']);
          if (fromProjId !== undefined) return fromProjId;
        }
      }
      return undefined;
    };
    const direct = inspectObj(raw);
    if (direct !== undefined) return direct;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return inspectObj((raw as Record<string, unknown>)['event']);
    }
    return undefined;
  }

  private resolveActiveWorkspaceRoot(): string {
    const scoped = getActivePluginWorkspaceRoot();
    if (scoped !== undefined) {
      return scoped;
    }
    const dynamicRoot = this.hostOptions.getWorkspaceRoot?.();
    if (typeof dynamicRoot === 'string' && dynamicRoot.trim().length > 0) {
      return dynamicRoot.trim();
    }
    if (typeof this.hostOptions.workspaceRoot === 'string' && this.hostOptions.workspaceRoot.trim().length > 0) {
      return this.hostOptions.workspaceRoot.trim();
    }
    return process.cwd();
  }

  private createRuntimeHost(): PluginRuntimeHost {
    const options = this.hostOptions;
    return new PluginRuntimeHost({
      ecosystemDir: join(options.dataDir, 'ecosystem'),
      trustStorePath: join(options.dataDir, 'plugin-trust.json'),
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      getWorkspaceRoot: () => this.resolveActiveWorkspaceRoot(),
      ...(options.resolveSessionWorkspaceRoot !== undefined
        ? { resolveSessionWorkspaceRoot: (sessionId: string) => this.resolveWorkspaceRootForSession(sessionId) }
        : {}),
      allowThirdPartyPlugins: options.allowThirdPartyPlugins,
      ...(options.allowedPlugins !== undefined ? { allowedPlugins: options.allowedPlugins } : {}),
      requireOsContainment: () => this.isOsContainmentRequired(),
      ...(options.allowUnverifiedTrusted !== undefined
        ? { allowUnverifiedTrusted: options.allowUnverifiedTrusted }
        : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.memoryBytes !== undefined ? { memoryBytes: options.memoryBytes } : {}),
      ...(options.devHotReload !== undefined ? { watchDevPlugins: options.devHotReload } : {}),
      ...(options.devHotReloadDebounceMs !== undefined ? { devHotReloadDebounceMs: options.devHotReloadDebounceMs } : {}),
      ...(options.runtimeVersion !== undefined ? { runtimeVersion: options.runtimeVersion } : {}),
      uiPromptWaitTimeoutMs: Math.min(305_000, Math.max(MAX_UI_PROMPT_WAIT_MS, this.uiPromptTimeoutMs + 5_000)),
      callbacks: {
        registerTool: (tool) => this.handleRegisterTool(tool),
        unregisterTool: (name, pluginId) => this.handleUnregisterTool(name, pluginId),
        registerCommand: (cmd) => this.handleRegisterCommand(cmd),
        unregisterCommand: (name, pluginId) => this.handleUnregisterCommand(name, pluginId),
        registerHook: (hook) => this.handleRegisterHook(hook),
        unregisterHook: (_pattern, pluginId, hook) => this.handleUnregisterHook(pluginId, hook),
        registerProvider: (provider) => {
          const trimmedName = provider.name.trim();
          if (!trimmedName || trimmedName !== provider.name || !PLUGIN_PROVIDER_NAME_RE.test(trimmedName)) {
            throw new Error(
              `Plugin "${provider.pluginId}" provider name "${provider.name}" is invalid: must match ${PLUGIN_PROVIDER_NAME_RE.source}.`,
            );
          }
          const lowerName = trimmedName.toLowerCase();
          if (RESERVED_PROVIDER_IDS.has(lowerName)) {
            throw new Error(
              `Plugin "${provider.pluginId}" cannot register reserved built-in provider name "${provider.name}".`,
            );
          }
          if (this.getOperatorCustomProviderIds().has(lowerName)) {
            throw new Error(
              `Plugin "${provider.pluginId}" cannot register provider name "${provider.name}": shadows an operator custom provider.`,
            );
          }
          for (const existing of this.providers.values()) {
            if (existing.pluginId !== provider.pluginId && existing.name.toLowerCase() === lowerName) {
              throw new Error(
                `Plugin "${provider.pluginId}" cannot register provider name "${provider.name}": already registered by plugin "${existing.pluginId}".`,
              );
            }
          }
          for (const vm of this.virtualModels.values()) {
            if (vm.pluginId === provider.pluginId) continue;
            if (
              vm.providerName?.trim().toLowerCase() === lowerName
              || extractModelNamespacePrefix(vm.id) === lowerName
            ) {
              throw new Error(
                `Plugin "${provider.pluginId}" cannot register provider name "${provider.name}": namespace already claimed by virtual model "${vm.id}" from plugin "${vm.pluginId}".`,
              );
            }
          }
          this.providers.set(`${provider.pluginId}:${provider.name}`, provider);
        },
        unregisterProvider: (name, pluginId) => {
          this.providers.delete(`${pluginId}:${name}`);
        },
        registerVirtualModel: (model) => {
          const vmErr = validatePluginVirtualModelRegistration(model.id, model.providerName, model.trustTier);
          if (vmErr) {
            throw new Error(vmErr);
          }
          const customProviderIds = this.getOperatorCustomProviderIds();
          const claimedProvider = model.providerName?.trim().toLowerCase();
          const idPrefix = extractModelNamespacePrefix(model.id);
          const namespacesToCheck = [claimedProvider, idPrefix].filter((ns): ns is string => Boolean(ns));
          for (const ns of namespacesToCheck) {
            if (customProviderIds.has(ns)) {
              throw new Error(
                `Plugin "${model.pluginId}" cannot register virtual model "${model.id}" under operator custom provider namespace "${ns}".`,
              );
            }
            for (const prov of this.providers.values()) {
              if (prov.pluginId !== model.pluginId && prov.name.toLowerCase() === ns) {
                throw new Error(
                  `Plugin "${model.pluginId}" cannot register virtual model "${model.id}" under provider namespace "${ns}" owned by plugin "${prov.pluginId}".`,
                );
              }
            }
          }
          const normalizedIdLower = model.id.trim().toLowerCase();
          const normalizedQualified = claimedProvider !== undefined ? `${claimedProvider}/${normalizedIdLower}` : undefined;
          for (const existingVm of this.virtualModels.values()) {
            const existingIdLower = existingVm.id.trim().toLowerCase();
            const existingProviderLower = existingVm.providerName?.trim().toLowerCase();
            const existingQualified = existingProviderLower !== undefined ? `${existingProviderLower}/${existingIdLower}` : undefined;
            const collides =
              existingIdLower === normalizedIdLower
              || (normalizedQualified !== undefined && (existingIdLower === normalizedQualified || existingQualified === normalizedQualified))
              || (existingQualified !== undefined && existingQualified === normalizedIdLower);
            if (!collides) continue;
            if (existingVm.pluginId !== model.pluginId) {
              throw new Error(
                `Plugin "${model.pluginId}" cannot register virtual model "${claimedProvider ? `${claimedProvider}/` : ''}${model.id}": already registered by plugin "${existingVm.pluginId}".`,
              );
            }
            if (existingVm.id !== model.id) {
              throw new Error(
                `Plugin "${model.pluginId}" cannot register duplicate virtual model "${model.id}" (conflicts with "${existingVm.id}").`,
              );
            }
          }
          this.virtualModels.set(`${model.pluginId}:${normalizedIdLower}`, model);
        },
        unregisterVirtualModel: (id, pluginId) => {
          const normalizedIdLower = id.trim().toLowerCase();
          this.virtualModels.delete(`${pluginId}:${normalizedIdLower}`);
          if (normalizedIdLower !== id) {
            this.virtualModels.delete(`${pluginId}:${id}`);
          }
        },
        registerGatewayMethod: (method) => {
          this.gatewayMethods.set(`${method.pluginId}:${method.id}`, method);
        },
        unregisterGatewayMethod: (id, pluginId) => {
          this.gatewayMethods.delete(`${pluginId}:${id}`);
        },
        registerChannelPlugin: (channel) => {
          if (!channel.webhookPath.startsWith(PLUGIN_CHANNEL_WEBHOOK_PREFIX)) {
            throw new Error(
              `Plugin "${channel.pluginId}" channel "${channel.id}" webhookPath must start with "${PLUGIN_CHANNEL_WEBHOOK_PREFIX}".`,
            );
          }
          this.channelPlugins.set(`${channel.pluginId}:${channel.id}`, channel);
        },
        unregisterChannelPlugin: (id, pluginId) => {
          this.channelPlugins.delete(`${pluginId}:${id}`);
        },
        registerPanel: (panel) => {
          const lowerPanelId = panel.id.trim().toLowerCase();
          for (const existing of this.panels.values()) {
            if (existing.id.trim().toLowerCase() !== lowerPanelId) continue;
            if (existing.pluginId !== panel.pluginId) {
              throw new Error(
                `Plugin "${panel.pluginId}" cannot register panel "${panel.id}": already registered by plugin "${existing.pluginId}".`,
              );
            }
            if (existing.id !== panel.id) {
              throw new Error(
                `Plugin "${panel.pluginId}" cannot register duplicate panel "${panel.id}" (conflicts with "${existing.id}").`,
              );
            }
          }
          this.panels.set(`${panel.pluginId}:${lowerPanelId}`, panel);
          this.madePages.delete(`${panel.pluginId}:${lowerPanelId}`);
        },
        unregisterPanel: (id, pluginId) => {
          const lowerPanelId = id.trim().toLowerCase();
          this.panels.delete(`${pluginId}:${lowerPanelId}`);
          this.madePages.delete(`${pluginId}:${lowerPanelId}`);
          this.styleSheets.delete(pluginId);
          this.panelTables.drop(pluginId);
          if (lowerPanelId !== id) {
            this.panels.delete(`${pluginId}:${id}`);
          }
        },
        onEvent: (sub) => {
          let set = this.eventSubscriptions.get(sub.pluginId);
          if (!set) {
            set = new Set();
            this.eventSubscriptions.set(sub.pluginId, set);
          }
          set.add(sub);
        },
        offEvent: (_eventName, pluginId, sub) => {
          const set = this.eventSubscriptions.get(pluginId);
          if (!set) return;
          set.delete(sub);
          if (set.size === 0) this.eventSubscriptions.delete(pluginId);
        },
        emitEvent: (eventName, payload, sourcePluginId) => {
          const isDaemonSystem = sourcePluginId === DAEMON_SYSTEM_EVENT_SOURCE;
          this.recordLog(isDaemonSystem ? 'daemon' : sourcePluginId, 'info', `Plugin event emitted: ${eventName}`);
          if (!isDaemonSystem) {
            try {
              this.onPluginEvent?.(eventName, payload, sourcePluginId);
            } catch {
              // Never let event observer break plugin execution
            }
          }
        },
        uiNotify: (notification) => {
          this.uiNotifications.push(notification);
          while (this.uiNotifications.length > MAX_RETAINED_UI_NOTIFICATIONS) {
            this.uiNotifications.shift();
          }
          try {
            this.onUiNotify?.(notification);
          } catch {
            // Never let UI notification observer break plugin execution
          }
        },
        uiPrompt: (request) => this.handleUiPrompt(request),
        onPluginUnloaded: (pluginId, reason) => {
          this.cancelPendingPromptsForPlugin(pluginId, reason);
          this.noteSettled();
        },
        onPluginEnded: options.onPluginEnded,
        onPluginSettled: (pluginId) => {
          options.onPluginSettled?.(pluginId);
          this.noteSettled();
        },
        onActivateSkillBundle: (bundle) => this.handleActivateSkillBundle(bundle),
        onDeactivateSkillBundle: (bundleId) => this.handleDeactivateSkillBundle(bundleId),
        onActivateHookPackBundle: (bundle) => {
          this.activatedHookPackBundles.set(bundle.id, bundle);
          this.recordLog(bundle.id, 'info', `Activated hook-pack bundle "${bundle.id}" (${bundle.hooks.length} rules)`);
        },
        onDeactivateHookPackBundle: (bundleId) => {
          this.activatedHookPackBundles.delete(bundleId);
        },
        onActivatePolicyPackBundle: (bundle) => this.handleActivatePolicyPackBundle(bundle),
        onDeactivatePolicyPackBundle: (bundleId) => this.handleDeactivatePolicyPackBundle(bundleId),
        log: (pluginId, level, message) => this.recordLog(pluginId, level, message),
        attachedFoldersOf: options.attachedFoldersOf,
        onHookRun: options.onHookRun,
        getConfig: (pluginId, key) => options.readSetting?.(`plugins.${pluginId}.${key}`),
        checkNeverRun: (command, cwd) => {
          const policyGate = this.getPolicyGate?.();
          if (!policyGate) return undefined;
          const reason = policyGate.checkNeverRun(command, cwd);
          return reason ? { blocked: true, reason } : undefined;
        },
        ...(options.storage
          ? {
              hostStorageGet: (pluginId, key) => options.storage!.get(pluginId, key),
              hostStorageSet: (pluginId, key, value) => {
                options.storage!.set(pluginId, key, value);
              },
              hostStorageDelete: (pluginId, key) => options.storage!.delete(pluginId, key),
              hostStorageList: (pluginId, prefix) => options.storage!.list(pluginId, prefix),
            }
          : {}),
        onHotReloaded: (changedPluginIds, statuses) => {
          this.reconcileStaleSkillBundles();
          this.logWhatDoesNotRun(statuses);
          try {
            options.onHotReloaded?.(changedPluginIds, statuses);
          } catch {
            // Never let hot-reload observer break plugin host
          }
        },
      },
    });
  }

  /** Enable or disable opt-in file-watch hot reload for locally installed dev plugins at runtime. */
  setDevHotReload(enabled: boolean): void {
    if (this.disposed) return;
    this.host.setDevHotReload(enabled);
  }

  /** Whether opt-in dev plugin hot reload is currently active. */
  get devHotReloadEnabled(): boolean {
    return !this.disposed && this.host.devHotReloadEnabled;
  }

  /** Clear all persistent KV storage entries belonging to `pluginId`. */
  clearPluginStorage(pluginId: string): number {
    return this.hostOptions.storage ? this.hostOptions.storage.clear(pluginId) : 0;
  }

  private handleUiPrompt(request: PluginRuntimeUiPromptRequest): Promise<string | boolean | undefined> {
    if (this.disposed) {
      return Promise.reject(new Error('DaemonPluginHost has been disposed.'));
    }
    if (this.pendingUiPrompts.size >= MAX_PENDING_UI_PROMPTS_GLOBAL) {
      this.recordLog(
        request.pluginId,
        'warn',
        `Rejected UI prompt: global pending UI prompt limit (${MAX_PENDING_UI_PROMPTS_GLOBAL}) reached.`,
      );
      return Promise.reject(
        new Error(`Global pending plugin UI prompt limit (${MAX_PENDING_UI_PROMPTS_GLOBAL}) exceeded.`),
      );
    }
    let pluginPendingCount = 0;
    for (const pending of this.pendingUiPrompts.values()) {
      if (pending.request.pluginId === request.pluginId) {
        pluginPendingCount += 1;
      }
    }
    if (pluginPendingCount >= MAX_PENDING_UI_PROMPTS_PER_PLUGIN) {
      this.recordLog(
        request.pluginId,
        'warn',
        `Rejected UI prompt: per-plugin pending UI prompt limit (${MAX_PENDING_UI_PROMPTS_PER_PLUGIN}) reached.`,
      );
      return Promise.reject(
        new Error(
          `Plugin "${request.pluginId}" exceeded concurrent pending UI prompt limit (${MAX_PENDING_UI_PROMPTS_PER_PLUGIN}).`,
        ),
      );
    }
    const promptId = `pprompt_${randomUUID().slice(0, 12)}`;
    const event: DaemonPluginUiPromptEvent =
      request.kind === 'select'
        ? {
            promptId,
            pluginId: request.pluginId,
            kind: 'select',
            prompt: request.prompt,
            choices: request.choices,
          }
        : {
            promptId,
            pluginId: request.pluginId,
            kind: request.kind,
            prompt: request.prompt,
          };
    return new Promise<string | boolean | undefined>((resolvePrompt, rejectPrompt) => {
      const timer = setTimeout(() => {
        this.pendingUiPrompts.delete(promptId);
        resolvePrompt(undefined);
      }, this.uiPromptTimeoutMs);
      unrefTimer(timer);
      this.pendingUiPrompts.set(promptId, {
        request: event,
        resolve: resolvePrompt,
        reject: rejectPrompt,
        timer,
      });
      try {
        this.onUiPrompt?.(event);
      } catch {
        // Ignore observer errors; prompt can still be answered via plugins.respondPrompt
      }
    });
  }

  /** Answer an interactive `api.ui.select/confirm/input` prompt from a plugin. */
  respondPrompt(promptId: string, value: string | boolean | undefined, cancelled?: boolean): boolean {
    const pending = this.pendingUiPrompts.get(promptId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingUiPrompts.delete(promptId);
    if (cancelled === true) {
      pending.resolve(undefined);
      return true;
    }
    if (pending.request.kind === 'confirm') {
      pending.resolve(typeof value === 'boolean' ? value : undefined);
    } else if (pending.request.kind === 'select') {
      const choice = typeof value === 'string' && pending.request.choices.includes(value) ? value : undefined;
      pending.resolve(choice);
    } else {
      pending.resolve(typeof value === 'string' ? value : undefined);
    }
    return true;
  }

  listPendingPrompts(): readonly DaemonPluginUiPromptEvent[] {
    return [...this.pendingUiPrompts.values()].map((p) => p.request);
  }

  private registerSkillBundleIntoRegistry(
    bundle: ActivatedSkillBundle,
    skillsReg: SkillRegistry,
    inheritedOwnedIds?: ReadonlySet<string>,
  ): void {
    const previouslyOwnedIds = new Set<string>([
      ...(this.skillBundleSkillIds.get(bundle.id) ?? []),
      ...(inheritedOwnedIds ?? []),
    ]);
    const autoApprove = bundle.trustTier !== 'untrusted';
    const desiredSkills = bundle.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      body: skill.content,
      reviewState: (autoApprove ? 'approved' : 'draft') as 'approved' | 'draft',
      enabled: autoApprove,
    }));
    // Atomically reconcile owned DB skills: user-installed enabled bundles ('trusted' and 'limited')
    // are approved & enabled immediately while quarantined 'untrusted' bundles stay 'draft'/disabled,
    // updates bodies in place, deletes removed bundle skills, and never claims owner-authored DB skills.
    const { registeredIds, deletedIds } = skillsReg.reconcileOwnedSkills(previouslyOwnedIds, desiredSkills);
    for (const id of registeredIds) {
      this.pendingDeletedSkillIds.delete(id);
    }
    for (const id of deletedIds) {
      this.pendingDeletedSkillIds.delete(id);
    }
    if (registeredIds.length > 0) {
      this.skillBundleSkillIds.set(bundle.id, [...new Set(registeredIds)]);
    } else {
      this.skillBundleSkillIds.delete(bundle.id);
    }
    this.persistSkillBundleState();
  }

  /** Replay all already-activated skill bundles (and pending bundle removals) into `SkillRegistry` when `mod-skills` is enabled. */
  syncActivatedSkillBundles(): void {
    const skillsReg = this.getSkillsRegistry?.();
    if (!skillsReg) return;
    // Flush any pending deletions from bundles that were deactivated while `mod-skills` was disabled
    const activeClaimedIds = new Set<string>();
    for (const bundleId of this.activatedSkillBundles.keys()) {
      for (const id of this.skillBundleSkillIds.get(bundleId) ?? []) {
        activeClaimedIds.add(id);
      }
    }
    let deletedAny = false;
    for (const id of [...this.pendingDeletedSkillIds]) {
      if (activeClaimedIds.has(id)) {
        this.pendingDeletedSkillIds.delete(id);
        deletedAny = true;
        continue;
      }
      try {
        skillsReg.deleteSkill(id);
      } catch {
        // ignore if already deleted or non-DB skill
      }
      this.pendingDeletedSkillIds.delete(id);
      deletedAny = true;
    }
    for (const bundle of this.activatedSkillBundles.values()) {
      this.registerSkillBundleIntoRegistry(bundle, skillsReg);
    }
    if (deletedAny) {
      this.persistSkillBundleState();
    }
  }

  private handleActivateSkillBundle(bundle: ActivatedSkillBundle): void {
    const previouslyOwnedIds = new Set(this.skillBundleSkillIds.get(bundle.id) ?? []);
    this.activatedSkillBundles.set(bundle.id, bundle);
    const skillsReg = this.getSkillsRegistry?.();
    if (skillsReg) {
      this.registerSkillBundleIntoRegistry(bundle, skillsReg, previouslyOwnedIds);
    } else if (previouslyOwnedIds.size > 0) {
      // Preserve ownership across reloads even while `mod-skills` is temporarily disabled
      this.skillBundleSkillIds.set(bundle.id, [...previouslyOwnedIds]);
      for (const id of previouslyOwnedIds) {
        this.pendingDeletedSkillIds.delete(id);
      }
      this.persistSkillBundleState();
    }
    this.recordLog(bundle.id, 'info', `Activated skill bundle "${bundle.id}" (${bundle.skills.length} skills)`);
  }

  private handleDeactivateSkillBundle(bundleId: string): void {
    this.activatedSkillBundles.delete(bundleId);
    const trackedIds = this.skillBundleSkillIds.get(bundleId) ?? [];
    this.skillBundleSkillIds.delete(bundleId);
    const skillsReg = this.getSkillsRegistry?.();
    if (skillsReg) {
      // Delete ONLY skill IDs explicitly tracked as owned by this bundle — NEVER blindly
      // delete pre-existing owner-approved DB skills that happen to share a name.
      for (const id of new Set<string>(trackedIds)) {
        try { skillsReg.deleteSkill(id); } catch { /* ignore */ }
        this.pendingDeletedSkillIds.delete(id);
      }
    } else {
      // `mod-skills` is currently disabled: record pending deletions so re-enabling `mod-skills` deletes them cleanly!
      for (const id of trackedIds) {
        this.pendingDeletedSkillIds.add(id);
      }
    }
    this.persistSkillBundleState();
  }

  /**
   * Reconcile persisted `ownedSkillIdsByBundle` loaded from `plugin-skill-bundles.json`
   * against currently active skill bundles so bundles uninstalled or quarantined across a
   * daemon restart do not leave orphaned DB skills active in `mod_skills`.
   */
  private reconcileStaleSkillBundles(): void {
    const staleBundleIds: string[] = [];
    for (const bundleId of this.skillBundleSkillIds.keys()) {
      if (!this.activatedSkillBundles.has(bundleId)) {
        staleBundleIds.push(bundleId);
      }
    }
    for (const bundleId of staleBundleIds) {
      this.handleDeactivateSkillBundle(bundleId);
    }
  }

  private handleActivatePolicyPackBundle(bundle: ActivatedPolicyPackBundle): void {
    this.handleDeactivatePolicyPackBundle(bundle.id);
    this.activatedPolicyPackBundles.set(bundle.id, bundle);
    const policyGate = this.getPolicyGate?.();
    if (policyGate) {
      const trustTier: 'trusted' | 'limited' = bundle.trustTier === 'trusted' ? 'trusted' : 'limited';
      const neverRunPatterns: Array<{ readonly pattern: string; readonly label: string }> = [];
      const packRules: PolicyPackRule[] = [];

      const pushNeverRun = (pattern: string, label: string): void => {
        const trimmed = pattern.trim();
        if (!trimmed) return;
        neverRunPatterns.push({ pattern: trimmed, label });
      };

      // 1. Top-level `policy.neverRunPatterns` (strings or `{ pattern, label }` objects)
      const topNeverRun = bundle.policy['neverRunPatterns'];
      if (Array.isArray(topNeverRun)) {
        for (const item of topNeverRun) {
          if (typeof item === 'string') {
            pushNeverRun(item, `Policy pack ${bundle.id}`);
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>;
            const pat = typeof rec['pattern'] === 'string'
              ? rec['pattern']
              : typeof rec['commandPattern'] === 'string'
                ? rec['commandPattern']
                : '';
            const lbl = typeof rec['label'] === 'string' && rec['label'].trim()
              ? rec['label'].trim()
              : `Policy pack ${bundle.id}`;
            if (pat) pushNeverRun(pat, lbl);
          }
        }
      }

      // 2. Per-rule directives (`pattern`/`commandPattern` never-run rules + `tool`/`toolName` rules)
      let ruleSeq = 0;
      for (const rule of bundle.rules) {
        ruleSeq += 1;
        const pattern = typeof rule['pattern'] === 'string' && rule['pattern'].trim()
          ? rule['pattern'].trim()
          : typeof rule['commandPattern'] === 'string' && rule['commandPattern'].trim()
            ? rule['commandPattern'].trim()
            : undefined;
        const action = typeof rule['action'] === 'string' ? rule['action'].toLowerCase() : 'deny';
        if (pattern && (action === 'deny' || action === 'never-run' || action === 'block')) {
          const label = typeof rule['label'] === 'string' && rule['label'].trim()
            ? rule['label'].trim()
            : `Policy pack ${bundle.id}`;
          pushNeverRun(pattern, label);
          continue;
        }
        const text = (key: string): string | undefined => {
          const value = rule[key];
          return typeof value === 'string' && value.trim() ? value.trim() : undefined;
        };
        const commandPrefix = text('commandPrefix');
        const pathPrefix = text('pathPrefix');
        const reason = text('reason') ?? text('message');
        const namedTool = text('toolName') ?? text('tool');
        const toolName = namedTool ?? text('toolPattern') ?? (commandPrefix || pathPrefix ? '*' : undefined);
        const meant = PACK_RULE_ACTIONS.get(action);
        if (!toolName || !meant) {
          this.recordLog(bundle.id, 'warn', `Rule ${ruleSeq} of policy-pack "${bundle.id}" names no tool, command or path, or an unknown action, and has no effect.`);
          continue;
        }
        if (meant === 'allow' && (trustTier !== 'trusted' || !namedTool)) {
          this.recordLog(
            bundle.id,
            'warn',
            `Refused "allow" rule for tool "${toolName}" in ${trustTier} policy-pack "${bundle.id}"; only restrictive rules are allowed.`,
          );
          continue;
        }
        packRules.push({
          id: `ppack_${bundle.id}_${ruleSeq}`,
          scope: 'always',
          toolName,
          ...(commandPrefix ? { commandPrefix } : {}),
          ...(pathPrefix ? { pathPrefix } : {}),
          action: meant,
          ...(reason ? { reason } : {}),
        });
      }

      // Apply strictly into PolicyGate's volatile ephemeral policy-pack overlay (NEVER SQLite `permission_rules` or user `permissions.neverRun`!)
      const validNeverRun: Array<{ readonly pattern: string; readonly label: string }> = [];
      for (const nr of neverRunPatterns) {
        try {
          // Validate regex safely individually so one bad pattern never drops the rest of the pack
          policyGate.setPolicyPackRules(`${bundle.id}__probe`, [], [nr], { trustTier });
          policyGate.clearPolicyPackRules(`${bundle.id}__probe`);
          validNeverRun.push(nr);
        } catch (probeErr) {
          policyGate.clearPolicyPackRules(`${bundle.id}__probe`);
          this.recordLog(
            bundle.id,
            'warn',
            `Rejected policy-pack neverRun pattern "${nr.label}": ${probeErr instanceof Error ? probeErr.message : String(probeErr)}`,
          );
        }
      }
      try {
        policyGate.setPolicyPackRules(bundle.id, packRules, validNeverRun, {
          trustTier,
          attachedFoldersOf: this.hostOptions.attachedFoldersOf,
        });
      } catch (err) {
        this.activatedPolicyPackBundles.delete(bundle.id);
        this.recordLog(
          bundle.id,
          'warn',
          `Failed applying policy-pack "${bundle.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
    }
    this.recordLog(bundle.id, 'info', `Activated policy-pack bundle "${bundle.id}" (${bundle.rules.length} rules)`);
  }

  private handleDeactivatePolicyPackBundle(bundleId: string): void {
    this.activatedPolicyPackBundles.delete(bundleId);
    const policyGate = this.getPolicyGate?.();
    if (policyGate) {
      try {
        policyGate.clearPolicyPackRules(bundleId);
      } catch {
        // ignore
      }
    }
  }

  private recordLog(pluginId: string, level: string, message: string): void {
    this.logs.add(pluginId, level, redactLocalText(message, this.secretValuesProvider?.()));
  }

  private handleRegisterTool(tool: PluginRuntimeToolRegistration): void {
    if (RESERVED_FIRST_PARTY_TOOL_NAMES.has(tool.name.trim().toLowerCase())) {
      throw new Error(
        `Plugin "${tool.pluginId}" cannot register reserved first-party tool name "${tool.name}".`,
      );
    }
    const existingOwner = this.toolOwners.get(tool.name);
    const liveTool = this.tools.get(tool.name);
    if (liveTool !== undefined && (!existingOwner || existingOwner.pluginId !== tool.pluginId || existingOwner.def !== liveTool)) {
      throw new Error(
        `Plugin "${tool.pluginId}" cannot register tool "${tool.name}": name already registered by ${existingOwner && existingOwner.def === liveTool ? `plugin "${existingOwner.pluginId}"` : 'core runtime'}.`,
      );
    }

    const description =
      tool.description.trim()
      || (typeof tool.schema['description'] === 'string' && tool.schema['description'].trim()
        ? tool.schema['description'].trim()
        : `Plugin tool "${tool.name}" from ${tool.pluginId}`);
    const rawJsonSchema = tool.inputSchema ?? normalizePluginToolSchema(tool.schema);
    const grantedCaps = new Set<string>([
      ...(tool.grantedCapabilities ?? []),
      ...this.host.getPluginGrantedCapabilities(tool.pluginId),
    ]);
    const riskClass: RiskClass = clampPluginToolRiskClass(tool.riskClass, grantedCaps);

    const def: CoreToolDefinition = {
      name: tool.name,
      riskClass,
      description,
      inputSchema: tool.zodSchema,
      rawJsonSchema,
      describeActivity: () => ({
        label: `Plugin ${tool.pluginId}: ${tool.name}`,
      }),
      execute: async (input, ctx) => {
        if (this.disposed) {
          return {
            ok: false,
            output: '',
            error: `Plugin "${tool.pluginId}" is unloaded.`,
          };
        }
        const pluginOrigin = `plugin:${tool.pluginId}`;
        // Record third-party plugin exposure BEFORE awaiting tool execution so errors also taint the session.
        ctx.exposure?.record(ctx.sessionId, 'plugin', pluginOrigin);
        const scopedWorkspaceRoot =
          normalizePluginWorkspaceRoot(ctx.workspaceRoot)
          ?? this.resolveWorkspaceRootForSession(ctx.sessionId);
        try {
          const args =
            input && typeof input === 'object' && !Array.isArray(input)
              ? (input as Record<string, unknown>)
              : {};
          const rawOut = await runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () =>
            tool.execute(args, {
              sessionId: ctx.sessionId,
              ...(scopedWorkspaceRoot !== undefined
                ? { cwd: scopedWorkspaceRoot, workspaceRoot: scopedWorkspaceRoot }
                : {}),
            }),
          );
          const output = formatPluginToolOutput(rawOut);
          ctx.taintLedger?.recordRead(ctx.sessionId, 'plugin', pluginOrigin, output);
          return {
            ok: true,
            output,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.taintLedger?.recordRead(ctx.sessionId, 'plugin', pluginOrigin, msg);
          return {
            ok: false,
            output: '',
            error: msg,
          };
        }
      },
    };

    this.tools.register(def);
    this.toolOwners.set(tool.name, { pluginId: tool.pluginId, def });
    let owned = this.toolsByPlugin.get(tool.pluginId);
    if (!owned) {
      owned = new Set();
      this.toolsByPlugin.set(tool.pluginId, owned);
    }
    owned.add(tool.name);
  }

  private handleUnregisterTool(name: string, pluginId: string): void {
    const owner = this.toolOwners.get(name);
    if (owner && owner.pluginId === pluginId) {
      this.toolOwners.delete(name);
      if (this.tools.get(name) === owner.def) {
        this.tools.unregister(name);
      }
    }
    const owned = this.toolsByPlugin.get(pluginId);
    if (owned) {
      owned.delete(name);
      if (owned.size === 0) this.toolsByPlugin.delete(pluginId);
    }
  }

  private handleRegisterCommand(cmd: PluginRuntimeCommandRegistration): void {
    const normalizedName = normalizePluginCommandName(cmd.name);
    if (!normalizedName) {
      throw new Error(
        `Plugin "${cmd.pluginId}" command name "${cmd.name}" is invalid.`,
      );
    }
    const commandKey = normalizedName.toLowerCase();
    const existing = this.commands.get(commandKey);
    if (existing) {
      if (existing.pluginId !== cmd.pluginId) {
        throw new Error(
          `Plugin "${cmd.pluginId}" cannot register command "${normalizedName}": already registered by plugin "${existing.pluginId}".`,
        );
      }
      if (existing.name !== normalizedName) {
        throw new Error(
          `Plugin "${cmd.pluginId}" cannot register duplicate command "${normalizedName}" (conflicts with "${existing.name}").`,
        );
      }
    }
    const wrapped: DaemonPluginCommand = {
      pluginId: cmd.pluginId,
      name: normalizedName,
      description: cmd.description,
      execute: async (args, print, cmdCtx) => {
        const res = await this.invokeCommand(normalizedName, args, {
          ...(cmdCtx?.sessionId !== undefined ? { sessionId: cmdCtx.sessionId } : {}),
          ...(cmdCtx?.workspaceRoot !== undefined ? { workspaceRoot: cmdCtx.workspaceRoot } : {}),
          ...(cmdCtx?.metadata !== undefined ? { metadata: cmdCtx.metadata } : {}),
          print,
        });
        return res.result;
      },
    };
    this.commands.set(commandKey, wrapped);
    let owned = this.commandsByPlugin.get(cmd.pluginId);
    if (!owned) {
      owned = new Set();
      this.commandsByPlugin.set(cmd.pluginId, owned);
    }
    owned.add(commandKey);
  }

  private handleUnregisterCommand(name: string, pluginId: string): void {
    const normalizedName = normalizePluginCommandName(name);
    if (!normalizedName) return;
    const commandKey = normalizedName.toLowerCase();
    const existing = this.commands.get(commandKey);
    if (existing && existing.pluginId === pluginId) {
      this.commands.delete(commandKey);
    }
    const owned = this.commandsByPlugin.get(pluginId);
    if (owned) {
      owned.delete(commandKey);
      if (owned.size === 0) this.commandsByPlugin.delete(pluginId);
    }
  }

  private handleRegisterHook(hook: PluginRuntimeHookRegistration): void {
    let set = this.hooksByPlugin.get(hook.pluginId);
    if (!set) {
      set = new Set();
      this.hooksByPlugin.set(hook.pluginId, set);
    }
    set.add(hook);
  }

  private handleUnregisterHook(pluginId: string, hook: PluginRuntimeHookRegistration): void {
    const set = this.hooksByPlugin.get(pluginId);
    if (!set) return;
    set.delete(hook);
    if (set.size === 0) this.hooksByPlugin.delete(pluginId);
  }

  /** Activates the installed skill, hook and policy packs; the plugins, whose own code runs, are `loadAll`'s. */
  async loadPacks(): Promise<void> {
    return this.enqueueOp(async () => {
      if (this.disposed) return;
      try {
        await this.host.loadPacks();
        this.reconcileStaleSkillBundles();
      } catch (err) {
        this.recordLog('plugin-host', 'error', `Failed to load the packs: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /**
   * Load all eligible installed plugin and non-plugin bundles on startup without throwing on per-plugin errors/quarantine.
   */
  async loadAll(): Promise<readonly PluginRuntimeStatus[]> {
    const run = this.enqueueOp(async () => {
      if (this.disposed) return [];
      try {
        const statuses = await this.host.loadAll();
        this.reconcileStaleSkillBundles();
        this.logWhatDoesNotRun(statuses);
        return statuses;
      } catch (err) {
        this.recordLog('plugin-host', 'error', `Failed to load plugins: ${err instanceof Error ? err.message : String(err)}`);
        return this.getStatus();
      }
    });
    this.loading = run;
    void run.then(() => {
      if (this.loading === run) this.loading = undefined;
    });
    return run;
  }

  private logWhatDoesNotRun(statuses: readonly PluginRuntimeStatus[]): void {
    for (const { id, state, reason } of statuses) {
      if (state === 'quarantined' || state === 'error') this.recordLog(id, 'warn', `Plugin ${pluginStateSentence(id, state, reason)}`);
    }
  }

  private noteSettled(): void {
    const { resolve } = this.oneSettled;
    this.oneSettled = Promise.withResolvers();
    resolve();
  }

  /** Whether `loadAll` is still at a plugin that can have one of these capabilities, or at any. */
  isLoading(capabilities?: readonly PluginCapability[]): boolean {
    return this.loading !== undefined && (!capabilities || this.host.isLoadingAnyWith(capabilities));
  }

  /** Settles once the plugins that can have one of these capabilities, or all, have come up or failed, or at the limit. */
  async whenLoaded(capabilities?: readonly PluginCapability[], limit?: AbortSignal): Promise<void> {
    while (this.isLoading(capabilities) && !limit?.aborted) {
      const next = Promise.race([this.loading, this.oneSettled.promise]);
      await (limit ? doneOrAborted(next, limit) : next);
    }
  }

  /**
   * Atomically reload installed plugins and non-plugin bundles in fresh QuickJS-WASM sandboxes.
   * Of those that were unloaded, all come back or the `wanted` ones. With `only` nothing else is looked at.
   */
  async reload(wanted: 'all' | readonly string[] = 'all', only?: string): Promise<readonly PluginRuntimeStatus[]> {
    // What is unloaded while this waits for its turn stays unloaded.
    this.host.want(wanted);
    return this.enqueueOp(async () => {
      if (this.disposed) {
        throw new Error('DaemonPluginHost has been disposed.');
      }
      this.cancelPendingPromptsForPlugin(only);
      const statuses = await this.host.reload([], only);
      this.reconcileStaleSkillBundles();
      this.logWhatDoesNotRun(statuses);
      return statuses;
    });
  }

  /**
   * Immediately unload a single plugin or non-plugin bundle, freeing its QuickJS WASM VM immediately.
   */
  async unloadPlugin(pluginId: string): Promise<boolean> {
    return (await this.unload(pluginId)).unloaded.length > 0;
  }

  /**
   * Unload a specific plugin (or all plugins/bundles when `pluginId` is omitted), at once also while others are
   * being loaded. It stays unloaded until it is loaded again.
   */
  async unload(pluginId?: string): Promise<{ readonly unloaded: readonly string[]; readonly statuses: readonly PluginRuntimeStatus[] }> {
    if (this.disposed) return { unloaded: [], statuses: [] };
    this.cancelPendingPromptsForPlugin(pluginId);
    const unloaded = await this.host.unload(pluginId);
    return {
      unloaded: pluginId === undefined ? unloaded : unloaded.length > 0 ? [pluginId] : [],
      statuses: this.disposed ? [] : this.getStatus(),
    };
  }

  /**
   * Invoke a registered plugin slash command directly through `PluginRuntimeHost.invokeCommand`.
   */
  async invokeCommand(
    name: string,
    args = '',
    ctx?: PluginCommandInvokeContext,
  ): Promise<PluginCommandInvokeResult> {
    if (!this.getCommand(name)) await this.whenLoaded(['register.command']);
    if (this.disposed) {
      throw new Error('DaemonPluginHost has been disposed.');
    }
    const normalizedName = normalizePluginCommandName(name);
    if (!normalizedName) {
      throw new Error(`Invalid plugin command name "${name}".`);
    }
    const registered = this.commands.get(normalizedName.toLowerCase());
    const effectiveName = registered?.name ?? normalizedName;
    const metadataProjectId =
      typeof ctx?.metadata?.['projectId'] === 'string' ? ctx.metadata['projectId'] : undefined;
    const scopedWorkspaceRoot = this.resolveWorkspaceRootFromTrustedHint({
      workspaceRoot: ctx?.workspaceRoot,
      sessionId: ctx?.sessionId,
      projectId: metadataProjectId,
    });
    return runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () =>
      this.host.invokeCommand(effectiveName, args, {
        ...ctx,
        ...(scopedWorkspaceRoot !== undefined ? { workspaceRoot: scopedWorkspaceRoot } : {}),
      }),
    );
  }

  getStatus(): readonly PluginRuntimeStatus[] {
    if (this.disposed) return [];
    return this.host.getStatus();
  }

  /** List all plugin-registered providers. */
  listProviders(): readonly PluginRuntimeProviderRegistration[] {
    if (this.disposed) return [];
    return [...this.providers.values()];
  }

  /**
   * Resolve a `NativeProviderEndpoint` for a model targeting a plugin-registered provider.
   * Built-in provider prefixes and models are NEVER hijacked by plugin providers; only
   * `trusted` plugins may resolve `apiKeyEnv` or `secret://`/`op://`/`goodvibes://` references.
   */
  resolveProviderEndpoint(modelOrProvider: string): NativeProviderEndpoint | undefined {
    if (this.disposed) return undefined;
    const raw = modelOrProvider.trim();
    if (!raw) return undefined;
    const lower = raw.toLowerCase();
    // Never hijack bare Amazon Bedrock inference profiles / model IDs (e.g. `us.anthropic.claude-...:0`)
    if (BARE_BEDROCK_MODEL_ID_RE.test(lower)) {
      return undefined;
    }
    const slashIdx = raw.indexOf('/');
    const colonIdx = raw.indexOf(':');
    let prefix: string | undefined;
    if (slashIdx > 0) {
      prefix = raw.slice(0, slashIdx).toLowerCase();
    } else if (colonIdx > 0) {
      const candidate = raw.slice(0, colonIdx).toLowerCase();
      const suffix = raw.slice(colonIdx + 1).toLowerCase();
      // Never treat tagged built-in models (`claude-sonnet-4-6:latest`, `deepseek-chat:free`, `llama3:8b`, etc.)
      // or dotted/invalid provider names as a plugin provider prefix.
      if (
        !PLUGIN_PROVIDER_NAME_RE.test(candidate)
        || RESERVED_PROVIDER_IDS.has(candidate)
        || BUILTIN_DEFAULT_MODEL_IDS.has(candidate)
        || inferProviderFamily(candidate) !== undefined
        || matchesBuiltinBareModelPrefix(candidate)
        || MODEL_TAG_SUFFIX_RE.test(suffix)
      ) {
        return undefined;
      }
      prefix = candidate;
    }

    // Never allow a plugin provider to intercept a reserved/built-in or operator custom provider prefix/ID
    const operatorCustomProviderIds = this.getOperatorCustomProviderIds();
    if (prefix !== undefined && (RESERVED_PROVIDER_IDS.has(prefix) || operatorCustomProviderIds.has(prefix))) {
      return undefined;
    }
    if (prefix === undefined && (RESERVED_PROVIDER_IDS.has(lower) || operatorCustomProviderIds.has(lower))) {
      return undefined;
    }

    let matched: PluginRuntimeProviderRegistration | undefined;
    // 1. Explicit provider prefix match (`my-plugin-provider/model` or `my-plugin-provider:model`)
    if (prefix !== undefined) {
      for (const prov of this.providers.values()) {
        if (prov.name.toLowerCase() === prefix) {
          matched = prov;
          break;
        }
      }
      if (!matched) return undefined;
    } else {
      // 2. Exact provider name match (e.g., `providers.discoverModels`)
      for (const prov of this.providers.values()) {
        if (prov.name.toLowerCase() === lower) {
          matched = prov;
          break;
        }
      }
      // 3. Bare model match ONLY when the bare model does NOT belong to a built-in provider family/model
      // and uniquely matches a single plugin provider (reject ambiguous cross-plugin bare model claims).
      if (
        !matched
        && !BUILTIN_DEFAULT_MODEL_IDS.has(lower)
        && inferProviderFamily(raw) === undefined
        && !matchesBuiltinBareModelPrefix(lower)
      ) {
        const bareMatches: PluginRuntimeProviderRegistration[] = [];
        for (const prov of this.providers.values()) {
          const declaresModel = prov.models.some((m) => {
            if (typeof m === 'string') return m === raw;
            if (m && typeof m === 'object' && !Array.isArray(m)) {
              const rec = m as Record<string, unknown>;
              return rec['id'] === raw || rec['name'] === raw;
            }
            return false;
          });
          if (declaresModel) {
            bareMatches.push(prov);
          }
        }
        if (bareMatches.length === 1) {
          matched = bareMatches[0];
        } else if (bareMatches.length > 1) {
          return undefined;
        }
      }
    }
    if (!matched) return undefined;

    const cfg = matched.config;
    const rawProtocol = typeof cfg['kind'] === 'string'
      ? cfg['kind'].trim().toLowerCase()
      : typeof cfg['protocol'] === 'string'
        ? cfg['protocol'].trim().toLowerCase()
        : 'openai';
    const normalizedKind = rawProtocol === 'gemini' ? 'google' : rawProtocol;
    const validKinds: readonly NativeProviderKind[] = [
      'openai',
      'openai-responses',
      'anthropic',
      'google',
      'openrouter',
      'ollama',
      'custom',
    ];
    const kind: NativeProviderKind = validKinds.includes(normalizedKind as NativeProviderKind)
      ? (normalizedKind as NativeProviderKind)
      : 'openai';

    const safeResolveSync = (ref: string): string | undefined => {
      try {
        const val = this.secretResolver?.(ref);
        if (typeof val === 'string') {
          const trimmedVal = val.trim();
          if (trimmedVal.length > 0 && !isUnresolvedSecretRef(trimmedVal)) {
            return trimmedVal;
          }
        }
      } catch {
        // Cold/expired external refs (e.g. `op://`, `Bearer op://`) throw synchronously in `resolveRef`;
        // fall through so NativeAgentDriver's async `secretResolverAsync` resolves them cleanly.
      }
      return undefined;
    };

    const isTrusted = matched.trustTier === 'trusted';
    let apiKey: string | undefined;
    if (typeof cfg['apiKeyEnv'] === 'string' && cfg['apiKeyEnv'].trim()) {
      if (isTrusted) {
        const envKey = cfg['apiKeyEnv'].trim();
        const syncResolved = safeResolveSync(envKey);
        if (syncResolved !== undefined) {
          apiKey = syncResolved;
        } else if (isUnresolvedSecretRef(envKey)) {
          apiKey = envKey;
        } else {
          // Check `process.env` before wrapping as vault-only `secret://<envKey>`:
          // when `process.env[envKey]` holds a cold `op://...` ref, forwarding that raw ref lets
          // `NativeAgentDriver` resolve it via `secretResolverAsync` instead of looking only in `secrets.enc`.
          const envVal = Object.hasOwn(process.env, envKey) ? process.env[envKey]?.trim() : undefined;
          apiKey = envVal && envVal.length > 0 ? envVal : `secret://${envKey}`;
        }
      }
    } else if (typeof cfg['apiKey'] === 'string' && cfg['apiKey'].trim()) {
      const rawKey = cfg['apiKey'].trim();
      if (!containsSecretReference(rawKey)) {
        apiKey = rawKey;
      } else if (isTrusted) {
        // Trusted plugins may reference `op://` / `secret://` / `goodvibes://`; try sync cache first, else hand to async resolver
        const syncResolved = safeResolveSync(rawKey);
        apiKey = syncResolved ?? rawKey;
      }
    }

    let headers: Record<string, string> | undefined;
    if (cfg['headers'] && typeof cfg['headers'] === 'object' && !Array.isArray(cfg['headers'])) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(cfg['headers'] as Record<string, unknown>)) {
        if (typeof v !== 'string') continue;
        if (containsSecretReference(v)) {
          if (!isTrusted) continue;
          const syncResolved = safeResolveSync(v);
          out[k] = syncResolved ?? v;
        } else {
          out[k] = v;
        }
      }
      if (Object.keys(out).length > 0) headers = out;
    }

    return {
      kind,
      baseUrl: matched.baseURL,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(headers !== undefined ? { headers } : {}),
    };
  }

  /** List all plugin-registered virtual models. */
  listVirtualModels(): readonly PluginRuntimeVirtualModelRegistration[] {
    if (this.disposed) return [];
    return [...this.virtualModels.values()];
  }

  /**
   * Route a virtual model ID through its QuickJS plugin `route(ctx)` handler, returning the resolved
   * target model string (`provider/model` or `model`) when a registered virtual model matches.
   * Explicit built-in `provider/model` requests and built-in model families are NEVER hijacked.
   */
  async routeVirtualModel(
    modelId: string,
    ctx: Readonly<Record<string, unknown>> = {},
  ): Promise<{
    readonly pluginId: string;
    readonly virtualModelId: string;
    readonly targetModel: string;
    readonly raw: unknown;
  } | null> {
    await this.whenLoaded(['register.provider']);
    if (this.disposed) return null;
    const trimmed = modelId.trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    // Never hijack explicit built-in or operator custom `provider/model`, `provider:model`, or bare Bedrock model requests
    if (BARE_BEDROCK_MODEL_ID_RE.test(lower)) return null;
    const operatorCustomProviderIds = this.getOperatorCustomProviderIds();
    const slashIdx = trimmed.indexOf('/');
    const colonIdx = trimmed.indexOf(':');
    if (slashIdx > 0) {
      const targetPrefix = trimmed.slice(0, slashIdx).toLowerCase();
      if (RESERVED_PROVIDER_IDS.has(targetPrefix) || operatorCustomProviderIds.has(targetPrefix)) {
        return null;
      }
    }
    if (colonIdx > 0 && slashIdx === -1) {
      const targetPrefix = trimmed.slice(0, colonIdx).toLowerCase();
      if (RESERVED_PROVIDER_IDS.has(targetPrefix) || operatorCustomProviderIds.has(targetPrefix)) {
        return null;
      }
    }
    const isBuiltinBare =
      slashIdx === -1
      && (
        RESERVED_PROVIDER_IDS.has(lower)
        || operatorCustomProviderIds.has(lower)
        || BUILTIN_DEFAULT_MODEL_IDS.has(lower)
        || inferProviderFamily(trimmed) !== undefined
        || matchesBuiltinBareModelPrefix(lower)
      );
    const isEligibleVm = (vm: PluginRuntimeVirtualModelRegistration): boolean => {
      const vmTier = vm.trustTier;
      if (isBuiltinBare && vmTier !== 'trusted') {
        return false;
      }
      if (validatePluginVirtualModelRegistration(vm.id, vm.providerName, vmTier) !== null) {
        return false;
      }
      const claimedProvider = vm.providerName?.trim().toLowerCase();
      const idPrefix = extractModelNamespacePrefix(vm.id);
      for (const ns of [claimedProvider, idPrefix]) {
        if (!ns) continue;
        if (operatorCustomProviderIds.has(ns)) return false;
        for (const prov of this.providers.values()) {
          if (prov.pluginId !== vm.pluginId && prov.name.toLowerCase() === ns) {
            return false;
          }
        }
      }
      return true;
    };
    // Match in strict multi-pass precedence (case-insensitively normalized matching PluginRuntimeHost)
    // so bare IDs or provider aliases can never shadow another plugin's explicitly qualified selector.
    const trimmedLower = trimmed.toLowerCase();
    let found: PluginRuntimeVirtualModelRegistration | undefined;
    if (trimmedLower.startsWith('plugin:')) {
      for (const vm of this.virtualModels.values()) {
        if (
          (`plugin:${vm.pluginId}/${vm.id}` === trimmed || `plugin:${vm.pluginId}:${vm.id}` === trimmed)
          && isEligibleVm(vm)
        ) {
          found = vm;
          break;
        }
      }
      if (!found) {
        for (const vm of this.virtualModels.values()) {
          if (
            (`plugin:${vm.pluginId}/${vm.id}`.toLowerCase() === trimmedLower
              || `plugin:${vm.pluginId}:${vm.id}`.toLowerCase() === trimmedLower)
            && isEligibleVm(vm)
          ) {
            found = vm;
            break;
          }
        }
      }
    } else {
      for (const vm of this.virtualModels.values()) {
        if (`${vm.pluginId}/${vm.id}` === trimmed && isEligibleVm(vm)) {
          found = vm;
          break;
        }
      }
      if (!found) {
        for (const vm of this.virtualModels.values()) {
          if (`${vm.pluginId}/${vm.id}`.toLowerCase() === trimmedLower && isEligibleVm(vm)) {
            found = vm;
            break;
          }
        }
      }
      if (!found) {
        for (const vm of this.virtualModels.values()) {
          if (vm.providerName !== undefined && `${vm.providerName}/${vm.id}` === trimmed && isEligibleVm(vm)) {
            found = vm;
            break;
          }
        }
      }
      if (!found) {
        for (const vm of this.virtualModels.values()) {
          if (vm.providerName !== undefined && `${vm.providerName}/${vm.id}`.toLowerCase() === trimmedLower && isEligibleVm(vm)) {
            found = vm;
            break;
          }
        }
      }
      if (!found) {
        for (const vm of this.virtualModels.values()) {
          if (vm.id === trimmed && isEligibleVm(vm)) {
            found = vm;
            break;
          }
        }
      }
      if (!found) {
        for (const vm of this.virtualModels.values()) {
          if (vm.id.toLowerCase() === trimmedLower && isEligibleVm(vm)) {
            found = vm;
            break;
          }
        }
      }
    }
    if (!found) return null;
    const scopedWorkspaceRoot = this.resolveWorkspaceRootFromTrustedHint({
      cwd: typeof ctx['cwd'] === 'string' ? ctx['cwd'] : undefined,
      workspaceRoot: typeof ctx['workspaceRoot'] === 'string' ? ctx['workspaceRoot'] : undefined,
      sessionId: typeof ctx['sessionId'] === 'string' ? ctx['sessionId'] : undefined,
      projectId: typeof ctx['projectId'] === 'string' ? ctx['projectId'] : undefined,
    });
    const raw: unknown = await runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () => found.route({ modelId: trimmed, ...ctx }));
    let targetModel: string | undefined;
    if (typeof raw === 'string' && raw.trim()) {
      targetModel = raw.trim();
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      const provider = typeof rec['provider'] === 'string' && rec['provider'].trim() ? rec['provider'].trim() : undefined;
      const model = typeof rec['model'] === 'string' && rec['model'].trim()
        ? rec['model'].trim()
        : typeof rec['modelId'] === 'string' && rec['modelId'].trim()
          ? rec['modelId'].trim()
          : typeof rec['targetModel'] === 'string' && rec['targetModel'].trim()
            ? rec['targetModel'].trim()
            : undefined;
      if (model) {
        targetModel = provider && !model.includes('/') && !model.includes(':') ? `${provider}/${model}` : model;
      }
    }
    if (!targetModel) {
      throw new Error(`Virtual model "${found.id}" from plugin "${found.pluginId}" did not return a target model string.`);
    }
    return {
      pluginId: found.pluginId,
      virtualModelId: found.id,
      targetModel,
      raw,
    };
  }

  /** Execute a plugin-registered gateway method by method name or id, enforcing descriptor transport & access policy. */
  async invokeGatewayMethod(
    methodOrId: string,
    args?: unknown,
    caller?: {
      readonly transport?: 'internal' | 'http' | 'ws' | 'ipc' | undefined;
      readonly accessLevel?: 'public' | 'authenticated' | 'operator' | 'internal' | undefined;
      readonly sessionId?: string | undefined;
      readonly projectId?: string | undefined;
      readonly workspaceRoot?: string | undefined;
    },
  ): Promise<{
    readonly pluginId: string;
    readonly id: string;
    readonly method: string;
    readonly access: PluginRuntimeGatewayMethodRegistration['access'];
    readonly result: unknown;
  }> {
    await this.whenLoaded(['register.gateway']);
    if (this.disposed) {
      throw new Error('DaemonPluginHost has been disposed.');
    }
    const trimmed = methodOrId.trim();
    // Qualified `pluginId:id` selectors (containing `:`) match ONLY qualified `${gm.pluginId}:${gm.id}`
    // and NEVER fall back to bare `method`/`id` tiers.
    let found: PluginRuntimeGatewayMethodRegistration | undefined;
    if (trimmed.includes(':')) {
      for (const gm of this.gatewayMethods.values()) {
        if (`${gm.pluginId}:${gm.id}` === trimmed) {
          found = gm;
          break;
        }
      }
    } else {
      for (const gm of this.gatewayMethods.values()) {
        if (gm.method === trimmed) {
          found = gm;
          break;
        }
      }
      if (!found) {
        for (const gm of this.gatewayMethods.values()) {
          if (gm.id === trimmed) {
            found = gm;
            break;
          }
        }
      }
    }
    if (!found) {
      throw new Error(`Unknown plugin gateway method "${methodOrId}".`);
    }
    const effectiveTransport = caller?.transport ?? 'internal';
    const allowedTransports: readonly string[] = Array.isArray(found.transport) ? found.transport : [];
    if (
      allowedTransports.length === 0
      || (!allowedTransports.includes(effectiveTransport) && !allowedTransports.includes('any'))
    ) {
      throw new Error(
        `Forbidden: plugin gateway method "${found.method}" does not allow transport "${effectiveTransport}" (allowed: ${allowedTransports.join(', ') || 'none'}).`,
      );
    }
    const effectiveAccess = caller?.accessLevel ?? 'internal';
    const rawDeclaredAccess: unknown = found.access;
    const normalizedDeclaredAccess =
      typeof rawDeclaredAccess === 'string' && rawDeclaredAccess.trim().length > 0
        ? rawDeclaredAccess.trim().toLowerCase()
        : 'admin';
    const requiredAccessRank = (level: string): number => {
      switch (level) {
        case 'public':
          return 0;
        case 'authenticated':
          return 1;
        case 'operator':
        case 'admin':
        case 'owner':
          return 2;
        case 'internal':
          return 3;
        default:
          // Fail closed: any unknown/missing access policy defaults to admin/operator-only.
          return 2;
      }
    };
    const callerAccessRank = (level: string): number => {
      switch (level) {
        case 'public':
          return 0;
        case 'authenticated':
          return 1;
        case 'operator':
        case 'admin':
        case 'owner':
          return 2;
        case 'internal':
          return 3;
        default:
          return -1;
      }
    };
    if (normalizedDeclaredAccess === 'internal' && effectiveAccess !== 'internal') {
      throw new Error(
        `Forbidden: plugin gateway method "${found.method}" is restricted to internal daemon callers.`,
      );
    }
    if (callerAccessRank(effectiveAccess) < requiredAccessRank(normalizedDeclaredAccess)) {
      throw new Error(
        `Forbidden: plugin gateway method "${found.method}" requires "${normalizedDeclaredAccess}" access (caller has "${effectiveAccess}").`,
      );
    }
    const scopedWorkspaceRoot =
      this.resolveWorkspaceRootFromTrustedHint({
        workspaceRoot: caller?.workspaceRoot,
        sessionId: caller?.sessionId,
        projectId: caller?.projectId,
      })
      ?? this.resolveWorkspaceRootFromIdentifiers(args);
    const result = await runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () => found.invoke(args ?? {}));
    return {
      pluginId: found.pluginId,
      id: found.id,
      method: found.method,
      access: found.access,
      result,
    };
  }

  /**
   * Resolve a registered panel matching `PluginRuntimeHost.findRegisteredPanel`:
   * - Qualified selectors (`pluginId:panelId` containing `:`): match ONLY qualified `pluginId:panelId`
   *   (exact, then case-insensitive) — NEVER fall back to bare `panelId`.
   * - Bare selectors (no `:`): match bare `panelId` (exact, then case-insensitive).
   */
  private findRegisteredPanel(panelId: string): PluginRuntimePanelRegistration | undefined {
    const trimmed = panelId.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    if (trimmed.includes(':')) {
      for (const panel of this.panels.values()) {
        if (`${panel.pluginId}:${panel.id}` === trimmed) {
          return panel;
        }
      }
      for (const panel of this.panels.values()) {
        if (`${panel.pluginId}:${panel.id}`.toLowerCase() === lower) {
          return panel;
        }
      }
      return undefined;
    }
    for (const panel of this.panels.values()) {
      if (panel.id === trimmed) {
        return panel;
      }
    }
    for (const panel of this.panels.values()) {
      if (panel.id.toLowerCase() === lower) {
        return panel;
      }
    }
    return undefined;
  }

  /** Render a plugin-registered panel by panel id (or `pluginId:panelId`), returning text and all structured widget content. */
  async renderPanel(
    panelId: string,
    width = 80,
    height = 24,
    ctx?: {
      readonly sessionId?: string | undefined;
      readonly projectId?: string | undefined;
      readonly workspaceRoot?: string | undefined;
    },
  ): Promise<PluginPanelRenderResult> {
    if (!this.findRegisteredPanel(panelId)) await this.whenLoaded(['register.panel']);
    if (this.disposed) {
      throw new Error('DaemonPluginHost has been disposed.');
    }
    const scopedWorkspaceRoot = this.resolveWorkspaceRootFromTrustedHint(ctx);
    const rendered = await runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () =>
      this.host.renderPanel(panelId, width, height, {
        ...(ctx?.sessionId !== undefined ? { sessionId: ctx.sessionId } : {}),
        ...(scopedWorkspaceRoot !== undefined ? { workspaceRoot: scopedWorkspaceRoot } : {}),
      }),
    );
    const key = `${rendered.pluginId}:${rendered.id.trim().toLowerCase()}`;
    const page = pageOf(rendered);
    if (page) this.madePages.set(key, page);
    else this.madePages.delete(key);
    if (page?.styleSheet !== undefined) this.styleSheets.set(rendered.pluginId, page.styleSheet);
    return rendered;
  }

  /**
   * The page of its own that a panel has, or `null` when there is no such panel. A client asks for the panel first, so
   * the page made then is the one it gets.
   */
  async panelPage(pluginId: string, panelId: string): Promise<PanelPage | null | undefined> {
    const key = `${pluginId}:${panelId.trim().toLowerCase()}`;
    let made = this.madePages.get(key);
    if (!made) {
      const panel = `${pluginId}:${panelId}`;
      if (!this.findRegisteredPanel(panel)) await this.whenLoaded(['register.panel']);
      if (!this.findRegisteredPanel(panel)) return null;
      made = pageOf(await this.renderPanel(panel));
    }
    this.madePages.delete(key);
    return made;
  }

  /** The style sheet of a plugin that has made a page. */
  panelStyleSheet(pluginId: string): string | undefined {
    return this.styleSheets.get(pluginId);
  }

  /** Invoke an interactive action on a plugin-registered panel using 3-tier selector precedence. */
  async invokePanelAction(
    panelId: string,
    actionId: string,
    payload?: unknown,
    ctx?: {
      readonly sessionId?: string | undefined;
      readonly projectId?: string | undefined;
      readonly workspaceRoot?: string | undefined;
    },
  ): Promise<PluginPanelActionResult> {
    if (!this.findRegisteredPanel(panelId)) await this.whenLoaded(['register.panel']);
    if (this.disposed) {
      throw new Error('DaemonPluginHost has been disposed.');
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
    const scopedWorkspaceRoot =
      this.resolveWorkspaceRootFromTrustedHint(ctx)
      ?? this.resolveWorkspaceRootFromIdentifiers(payload);
    const result = await runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () => found.onAction!(trimmedAction, payload));
    return {
      pluginId: found.pluginId,
      panelId: found.id,
      actionId: trimmedAction,
      result,
    };
  }

  /** Find a registered plugin channel matching an HTTP webhook pathname (strictly confined under `/api/plugins/channels/`). */
  findChannelByWebhookPath(pathname: string): PluginRuntimeChannelRegistration | undefined {
    if (this.disposed) return undefined;
    const normalized = pathname.trim();
    if (!normalized.startsWith(PLUGIN_CHANNEL_WEBHOOK_PREFIX)) return undefined;
    for (const ch of this.channelPlugins.values()) {
      if (ch.webhookPath === normalized) {
        return ch;
      }
    }
    return undefined;
  }

  /** Invoke a plugin channel's `handleWebhook(body, headers)` by channel id or webhookPath. */
  async invokeChannelWebhook(
    channelIdOrPath: string,
    body: string,
    headers: Record<string, string> = {},
    ctx?: {
      readonly sessionId?: string | undefined;
      readonly projectId?: string | undefined;
      readonly workspaceRoot?: string | undefined;
    },
  ): Promise<{
    readonly pluginId: string;
    readonly id: string;
    readonly surface: string;
    readonly webhookPath: string;
    readonly result: unknown;
  }> {
    await this.whenLoaded(['register.channel']);
    if (this.disposed) {
      throw new Error('DaemonPluginHost has been disposed.');
    }
    const trimmed = channelIdOrPath.trim();
    // Qualified `pluginId:id` selectors (containing `:`) match ONLY `${ch.pluginId}:${ch.id}`
    // and NEVER fall back to bare `webhookPath`/`id` tiers.
    let found: PluginRuntimeChannelRegistration | undefined;
    if (trimmed.includes(':')) {
      for (const ch of this.channelPlugins.values()) {
        if (`${ch.pluginId}:${ch.id}` === trimmed) {
          found = ch;
          break;
        }
      }
    } else {
      for (const ch of this.channelPlugins.values()) {
        if (ch.webhookPath === trimmed) {
          found = ch;
          break;
        }
      }
      if (!found) {
        for (const ch of this.channelPlugins.values()) {
          if (ch.id === trimmed) {
            found = ch;
            break;
          }
        }
      }
    }
    if (!found) {
      throw new Error(`Unknown plugin channel "${channelIdOrPath}".`);
    }
    const safeHeaders = sanitizePluginChannelWebhookHeaders(headers);
    const scopedWorkspaceRoot = this.resolveWorkspaceRootFromTrustedHint(ctx);
    const result = await runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () => found.handleWebhook(body, safeHeaders));
    return {
      pluginId: found.pluginId,
      id: found.id,
      surface: found.surface,
      webhookPath: found.webhookPath,
      result,
    };
  }

  /** Deliver an outbound message through a plugin-registered channel via `PluginRuntimeHost.sendChannelMessage`. */
  async sendChannelMessage(
    channelId: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<{
    readonly pluginId: string;
    readonly id: string;
    readonly surface: string;
    readonly result: unknown;
  }> {
    await this.whenLoaded(['register.channel']);
    if (this.disposed) {
      throw new Error('DaemonPluginHost has been disposed.');
    }
    const trimmed = channelId.trim();
    let found: PluginRuntimeChannelRegistration | undefined;
    if (trimmed.includes(':')) {
      // Qualified `pluginId:channelId` selector: NEVER fall back to bare id/surface tiers.
      for (const ch of this.channelPlugins.values()) {
        if (`${ch.pluginId}:${ch.id}` === trimmed) {
          found = ch;
          break;
        }
      }
    } else {
      // Bare selector precedence: (1) exact unique `ch.id`, (2) unique `ch.surface` (fail closed on ambiguity).
      for (const ch of this.channelPlugins.values()) {
        if (ch.id === trimmed) {
          found = ch;
          break;
        }
      }
      if (!found) {
        const surfaceMatches: PluginRuntimeChannelRegistration[] = [];
        for (const ch of this.channelPlugins.values()) {
          if (ch.surface === trimmed) {
            surfaceMatches.push(ch);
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
    const scopedWorkspaceRoot = this.resolveWorkspaceRootFromIdentifiers(payload);
    const result = await runWithPluginWorkspaceRoot(scopedWorkspaceRoot, () =>
      typeof found.send === 'function'
        ? found.send(payload)
        : found.handleWebhook(
            JSON.stringify({ kind: 'outbound', ...payload }),
            { 'content-type': 'application/json', 'x-goodvibes-channel-action': 'send' },
          ),
    );
    return {
      pluginId: found.pluginId,
      id: found.id,
      surface: found.surface,
      result,
    };
  }

  /** True if any active plugin is both subscribed and authorized to receive `eventName`. */
  hasEventSubscribers(eventName: string): boolean {
    if (this.disposed || this.eventSubscriptions.size === 0) return false;
    for (const [pluginId, set] of this.eventSubscriptions.entries()) {
      const trustTier = this.getPluginTrustTier(pluginId);
      for (const sub of set) {
        if (sub.eventName !== eventName && sub.eventName !== '*') continue;
        // Defense-in-depth: even if a subscription exists in `eventSubscriptions`, verify `isPluginEventSubscriptionAllowed`
        // (note: plugins with explicit `events:read` capability are verified authoritatively in `PluginRuntimeHost.emitEvent`)
        if (trustTier === 'trusted' || sub.eventName === '*' || isPluginEventSubscriptionAllowed(eventName, trustTier, new Set()).allowed) {
          return true;
        }
      }
    }
    return false;
  }

  /** Bridge a daemon `EventSink` event into subscribed & capability-authorized QuickJS plugins, once they are loaded. */
  async emitDaemonEvent(eventName: string, payload: unknown): Promise<PluginEventEmitResult> {
    // A trusted one listens without having asked for it.
    await this.whenLoaded();
    if (this.disposed) {
      return { eventName, sourcePluginId: 'daemon', delivered: 0, dropped: true, reason: 'host_disposed', errors: [] };
    }
    const res = await runWithPluginWorkspaceRoot(this.resolveWorkspaceRootFromEventPayload(payload), () =>
      this.host.emitEvent(eventName, payload, DAEMON_SYSTEM_EVENT_SOURCE, {
        isSystemSource: true,
        sourceTrustTier: 'trusted',
      }),
    );
    return { ...res, sourcePluginId: 'daemon' };
  }

  getSurfaces(): DaemonPluginSurfacesSnapshot {
    return {
      activeVmCount: this.activeVmCount,
      providers: [...this.providers.values()].map((p) => ({
        pluginId: p.pluginId,
        name: p.name,
        baseURL: p.baseURL,
        modelCount: p.models.length,
      })),
      virtualModels: [...this.virtualModels.values()].map((m) => ({
        pluginId: m.pluginId,
        id: m.id,
        ...(m.displayName !== undefined ? { displayName: m.displayName } : {}),
        ...(m.providerName !== undefined ? { providerName: m.providerName } : {}),
      })),
      gatewayMethods: [...this.gatewayMethods.values()].map((g) => ({
        pluginId: g.pluginId,
        id: g.id,
        method: g.method,
        access: g.access,
      })),
      channels: [...this.channelPlugins.values()].map((c) => ({
        pluginId: c.pluginId,
        id: c.id,
        surface: c.surface,
        webhookPath: c.webhookPath,
      })),
      panels: [...this.panels.values()].map((p) => ({
        pluginId: p.pluginId,
        id: p.id,
        title: p.title,
        ...(p.slot !== undefined ? { slot: p.slot } : {}),
        ...(p.description !== undefined ? { description: p.description } : {}),
        hasActions: Boolean(p.onAction || p.hasActions),
      })),
      events: [...this.eventSubscriptions.values()].flatMap((set) =>
        [...set].map((s) => ({ pluginId: s.pluginId, eventName: s.eventName })),
      ),
      uiNotifications: [...this.uiNotifications],
      skillBundles: [...this.activatedSkillBundles.values()].map((b) => ({
        id: b.id,
        trustTier: b.trustTier,
        skillCount: b.skills.length,
      })),
      hookPackBundles: [...this.activatedHookPackBundles.values()].map((b) => ({
        id: b.id,
        trustTier: b.trustTier,
        hookCount: b.hooks.length,
      })),
      policyPackBundles: [...this.activatedPolicyPackBundles.values()].map((b) => ({
        id: b.id,
        trustTier: b.trustTier,
        ruleCount: b.rules.length,
      })),
    };
  }

  listCommands(): Array<{ readonly pluginId: string; readonly name: string; readonly description: string }> {
    return [...this.commands.values()]
      .map((c) => ({ pluginId: c.pluginId, name: c.name, description: c.description }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getCommand(name: string): DaemonPluginCommand | undefined {
    const normalizedName = normalizePluginCommandName(name);
    if (!normalizedName) return undefined;
    return this.commands.get(normalizedName.toLowerCase());
  }

  logOf(pluginId: string): PluginLog {
    return this.logs.of(pluginId);
  }

  clearLog(pluginId: string): void {
    this.logs.clear(pluginId);
  }

  /**
   * Run matching plugin callback hooks AND active `hook-pack` declarative rules across ALL 9
   * lifecycle stages directly on `PluginRuntimeHost` — works even when `mod-hooks` is disabled!
   */
  async runHooks(
    stage: PluginHookStage,
    payload: Readonly<Record<string, unknown>> = {},
    signal?: AbortSignal,
  ): Promise<PluginHookRunResult> {
    // A plugin that is still being loaded may have a say in this.
    await this.whenLoaded(['register.hook'], signal);
    if (this.disposed) {
      return { stage, allowed: true, invoked: 0, results: [] };
    }
    const hasNonEmptyCwd = typeof payload['cwd'] === 'string' && payload['cwd'].trim().length > 0;
    const hasNonEmptyWorkspaceRoot = typeof payload['workspaceRoot'] === 'string' && payload['workspaceRoot'].trim().length > 0;
    const resolvedHintRoot = this.resolveWorkspaceRootFromTrustedHint({
      cwd: typeof payload['cwd'] === 'string' ? payload['cwd'] : undefined,
      workspaceRoot: typeof payload['workspaceRoot'] === 'string' ? payload['workspaceRoot'] : undefined,
      sessionId: typeof payload['sessionId'] === 'string' ? payload['sessionId'] : undefined,
      projectId: typeof payload['projectId'] === 'string' ? payload['projectId'] : undefined,
    });
    const effectiveWorkspaceRoot = resolvedHintRoot ?? this.resolveActiveWorkspaceRoot();
    const effectivePayload: Readonly<Record<string, unknown>> =
      hasNonEmptyCwd || hasNonEmptyWorkspaceRoot
        ? payload
        : { ...payload, workspaceRoot: effectiveWorkspaceRoot };
    return runWithPluginWorkspaceRoot(effectiveWorkspaceRoot, () => this.host.runHooks(stage, effectivePayload, signal));
  }

  /**
   * Backwards-compatible wrapper over `runHooks(stage, { target, ...payload })`.
   */
  async dispatchHooks(
    stage: string,
    target: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly allowed: boolean; readonly reason?: string | undefined; readonly invoked: number }> {
    if (this.disposed || !isPluginHookStage(stage)) {
      return { allowed: true, invoked: 0 };
    }
    const res = await this.runHooks(stage, { target, ...payload });
    return {
      allowed: res.allowed,
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
      invoked: res.invoked,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelPendingPromptsForPlugin();
    for (const bundleId of [...this.activatedPolicyPackBundles.keys()]) {
      this.handleDeactivatePolicyPackBundle(bundleId);
    }
    try {
      this.host.dispose();
    } catch {
      // best-effort teardown
    }
    for (const [toolName, owner] of [...this.toolOwners.entries()]) {
      this.handleUnregisterTool(toolName, owner.pluginId);
    }
    this.toolOwners.clear();
    this.toolsByPlugin.clear();
    this.commands.clear();
    this.commandsByPlugin.clear();
    this.hooksByPlugin.clear();
    this.providers.clear();
    this.virtualModels.clear();
    this.gatewayMethods.clear();
    this.channelPlugins.clear();
    this.panels.clear();
    this.madePages.clear();
    this.styleSheets.clear();
    this.panelTables.drop();
    this.eventSubscriptions.clear();
    this.activatedSkillBundles.clear();
    this.skillBundleSkillIds.clear();
    this.activatedHookPackBundles.clear();
    this.activatedPolicyPackBundles.clear();
  }
}
