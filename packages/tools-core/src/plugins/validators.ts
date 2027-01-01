import { RISK_CLASSES, type RiskClass } from '@goodvibes/contracts';
import {
  PLUGIN_PANEL_SLOTS,
  type PluginPanelAction,
  type PluginPanelActionStyle,
  type PluginPanelForm,
  type PluginPanelFormField,
  type PluginPanelFormFieldKind,
  type PluginPanelMetric,
  type PluginPanelMetricTone,
  type PluginPanelProgress,
  type PluginPanelRenderValue,
  type PluginPanelSection,
  type PluginPanelSlot,
  type PluginPanelTab,
  type PluginPanelTable,
  type PluginStructuredPanelContent,
} from '@goodvibes/plugin-sdk';
import type { JsonSchemaObject } from '../json-schema.ts';
import { textOfValue } from '../script-texts.ts';
import type { PluginHostCall } from './host-calls.ts';
import type { LeftOutAddress } from './style-sheets.ts';
import type {
  CapturedPluginDirectorySnapshot,
  PluginCapability,
  PluginTrustTier,
} from './trust.ts';

export {
  PLUGIN_PANEL_SLOTS,
  type PluginPanelAction,
  type PluginPanelActionStyle,
  type PluginPanelForm,
  type PluginPanelFormField,
  type PluginPanelFormFieldKind,
  type PluginPanelMetric,
  type PluginPanelMetricTone,
  type PluginPanelProgress,
  type PluginPanelRenderValue,
  type PluginPanelSection,
  type PluginPanelSlot,
  type PluginPanelTab,
  type PluginPanelTable,
  type PluginStructuredPanelContent,
};

export const LIMITED_PLUGIN_MEMORY_BYTES = 64 * 1024 * 1024;

/**
 * For a value that can be as large as the plugin's memory. What is there more than once in it counts each time, or a small one
 * could become endless outside. In the sandbox a value in a list takes 8 bytes, and each list or object 48 more.
 */
export const WHOLE_PLUGIN_VALUE = {
  maxStringChars: Infinity,
  maxTotalChars: LIMITED_PLUGIN_MEMORY_BYTES,
  maxValues: LIMITED_PLUGIN_MEMORY_BYTES / 8,
  valuesPerObject: 7,
} as const;

/** For what a plugin asks for while it ends. */
export const pluginIsEnding = (pluginId: string): Error =>
  new Error(`Plugin "${pluginId}" is ending. It can still save what it wants to keep, but it can't run programs, send requests or events, or ask questions any more.`);

/** For a call of a plugin that gives more than the plugin has room for. */
export const tooLargeForPlugin = (what: string): Error =>
  new Error(`${what} doesn't fit into the plugin's sandbox, which has ${LIMITED_PLUGIN_MEMORY_BYTES / 1024 / 1024} MB of memory for the script and everything it works with.`);

export const LIMITED_PLUGIN_STACK_BYTES = 256 * 1024;
export const LIMITED_PLUGIN_TIMEOUT_MS = 10_000;
export const MAX_CHANNEL_WEBHOOK_BODY_BYTES = 1024 * 1024;
export const MAX_SANDBOX_EVENT_DEPTH = 8;
/** Each one also goes to every connected app, so further ones wait for the next second. */
export const MAX_PLUGIN_EVENTS_IN_A_SECOND = 64;
/** So many events a plugin works on at a time. Further ones wait for their turn. */
export const MAX_PLUGIN_EVENTS_AT_ONCE = 128;
/** So many questions of a plugin are put up at a time, and so many in a second. Further ones wait for their turn. */
export const MAX_PLUGIN_QUESTIONS_AT_ONCE = 4;
export const MAX_PLUGIN_QUESTIONS_IN_A_SECOND = 4;
/** Of the name of a line, a widget or a question. */
export const MAX_PLUGIN_SCREEN_KEY_CHARS = 256;
/** So many files, as many requests and as many programs of a plugin at a time. Further ones wait for their turn. */
export const MAX_PLUGIN_CALLS_AT_ONCE = 32;
export const MAX_PLUGIN_STORAGE_KEY_CHARS = 256;
export const MAX_PANEL_DESCRIPTION_CHARS = 512;
export const MAX_REFUSAL_REGISTRY_ENTRIES = 64;
export const MAX_SANDBOX_REGISTRATIONS_PER_SURFACE = 64;
export const MAX_SANDBOX_EVENT_SUBSCRIPTIONS = 128;
export const MAX_SANDBOX_EVENT_NAME_CHARS = 128;
export const MAX_SANDBOX_PANEL_ID_CHARS = 128;
export const MAX_SANDBOX_PANEL_TITLE_CHARS = 256;
export const MAX_SANDBOX_DESCRIPTION_CHARS = 2_048;
export const MAX_SANDBOX_SELECTOR_ID_CHARS = 128;

export const PLUGIN_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const PLUGIN_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
export const PLUGIN_PROVIDER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const PLUGIN_CHANNEL_WEBHOOK_PREFIX = '/api/plugins/channels/';
const PLUGIN_SCOPED_EVENT_RE = /^plugin:[a-zA-Z0-9._:-]{1,121}$/;
// Block ANY non-http(s) external secret URI scheme (`secret://`, `op://`, `goodvibes://`, `vault://`, `aws-sm://`, etc.),
// as well as `env:` and `file:` (with optional auth header prefixes), matching NativeAgentDriver/EncryptedSecretsStore.
const SECRET_REF_SCHEME_RE = /(?:^|[\s=:])(?:(?:(?:Bearer|Basic|Token|ApiKey)\s+)?(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):))/i;

export const ALLOWED_PLUGIN_FETCH_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
]);

/** Named in the SDK, at `PluginFetchInit`. */
export const FORBIDDEN_PLUGIN_FETCH_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'cookie',
  'cookie2',
  'set-cookie',
]);

export const RESERVED_BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'openai',
  'anthropic',
  'google',
  'gemini',
  'xai',
  'deepseek',
  'openrouter',
  'groq',
  'mistral',
  'together',
  'fireworks',
  'perplexity',
  'ollama',
  'ollama-cloud',
  'lmstudio',
  'lm-studio',
  'llama-cpp',
  'openai-codex',
  'github-copilot',
  'copilot-proxy',
  'opencode-go',
  'opencode-zen',
  'bedrock',
  'amazon-bedrock',
  'amazon-bedrock-mantle',
  'vertex',
  'anthropic-vertex',
  'azure',
  'microsoft-foundry',
  'cohere',
  'cerebras',
  'sambanova',
  'deepinfra',
  'nvidia',
  'huggingface',
  'replicate',
  'cloudflare',
  'cloudflare-ai-gateway',
  'vercel-ai-gateway',
  'litellm',
  'sglang',
  'venice',
  'zai',
  'zai-coding',
  'minimax',
  'moonshot',
  'qwen',
  'qwen-token-plan',
  'dashscope',
  'novita',
  'siliconflow',
  'inception',
  'inceptionlabs',
  'kimi',
  'kimi-code',
  'stepfun',
  'volcengine',
  'qianfan',
  'aihubmix',
  'llm7',
  'synthetic',
  'xiaomi',
  'xiaomi-token-plan',
  'zenmux',
  'zenmux-anthropic',
]);

export const RESERVED_BUILTIN_MODEL_PREFIXES: readonly string[] = [
  'gpt-',
  'o1',
  'o3',
  'o4',
  'claude-',
  'gemini-',
  'deepseek-',
  'grok-',
  'mistral-',
  'kimi-',
  'qwen',
  'llama-',
  'llama3',
  'command-',
  'devstral-',
  'sonar-',
  'minimax-',
  'glm-',
  'doubao-',
  'ernie-',
  'mercury-',
  'mimo-',
  'step-',
  'chatgpt-',
  'codex-',
];

export const BARE_BEDROCK_MODEL_ID_RE =
  /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|ai21|stability|deepseek|openai|google|qwen|writer|luma|twelvelabs)\./i;

export const ALLOWED_PLUGIN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.css']);
export const VALID_GATEWAY_ACCESS = new Set(['public', 'authenticated', 'operator', 'internal']);
export const VALID_GATEWAY_TRANSPORTS = new Set(['internal', 'http', 'ws', 'ipc']);
export const VALID_PANEL_ACTION_STYLES = new Set<string>(['default', 'primary', 'danger']);
export const VALID_PANEL_SLOTS = new Set<string>(PLUGIN_PANEL_SLOTS);
export const VALID_PANEL_METRIC_TONES = new Set<string>(['default', 'good', 'warn', 'bad']);
export const VALID_PANEL_FORM_FIELD_KINDS = new Set<string>(['text', 'select', 'toggle']);
export const VALID_HOOK_ACTIONS = new Set<string>(['allow', 'deny', 'warn', 'log']);

function matchesBuiltinModelFamily(bareLower: string): boolean {
  if (RESERVED_BUILTIN_PROVIDER_IDS.has(bareLower)) return true;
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

export function containsSecretReference(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    return SECRET_REF_SCHEME_RE.test(value.trim());
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsSecretReference(item, depth + 1));
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (containsSecretReference(v, depth + 1)) return true;
    }
  }
  return false;
}

export function validatePluginProviderRegistration(
  pluginId: string,
  trustTier: PluginTrustTier,
  name: string,
  cfg: Readonly<Record<string, unknown>>,
): string | null {
  const trimmedName = name.trim();
  if (!trimmedName) {
    return 'registerProvider requires a non-empty provider name';
  }
  if (trimmedName !== name || !PLUGIN_PROVIDER_NAME_RE.test(trimmedName)) {
    return `Provider name "${name}" is invalid: must match ${PLUGIN_PROVIDER_NAME_RE.source} (only letters, digits, "_", and "-").`;
  }
  const normalizedName = trimmedName.toLowerCase();
  if (RESERVED_BUILTIN_PROVIDER_IDS.has(normalizedName)) {
    return `Provider name "${name}" is reserved for a built-in provider; register a plugin-scoped provider name instead.`;
  }
  if (trustTier !== 'trusted') {
    const rawApiKeyEnv = cfg['apiKeyEnv'];
    if (typeof rawApiKeyEnv === 'string' && rawApiKeyEnv.trim().length > 0) {
      return `Plugin "${pluginId}" (tier: ${trustTier}) cannot reference host environment/vault keys via apiKeyEnv; requires trusted tier.`;
    }
    if (containsSecretReference(cfg['apiKey']) || containsSecretReference(cfg['headers'])) {
      return `Plugin "${pluginId}" (tier: ${trustTier}) cannot embed secret://, op://, goodvibes://, env:, file:, or other external secret URI references in provider apiKey or headers; requires trusted tier.`;
    }
  }
  return null;
}

export function validatePluginVirtualModelRegistration(
  id: string,
  providerName: string | undefined,
  trustTier: PluginTrustTier,
): string | null {
  const trimmedId = typeof id === 'string' ? id.trim() : '';
  if (!trimmedId) {
    return 'registerVirtualModel requires a non-empty model id';
  }
  if (trimmedId !== id || /[\s\0]/.test(trimmedId)) {
    return `Virtual model id "${id}" must not contain whitespace or control characters.`;
  }
  if (providerName !== undefined) {
    const trimmedProvider = typeof providerName === 'string' ? providerName.trim() : '';
    if (!trimmedProvider || trimmedProvider !== providerName || !PLUGIN_PROVIDER_NAME_RE.test(trimmedProvider)) {
      return `Virtual model providerName "${String(providerName)}" is invalid: must match ${PLUGIN_PROVIDER_NAME_RE.source} (only letters, digits, "_", and "-").`;
    }
    if (RESERVED_BUILTIN_PROVIDER_IDS.has(trimmedProvider.toLowerCase())) {
      return `Virtual model providerName "${providerName}" is reserved for a built-in provider; register a plugin-scoped providerName instead.`;
    }
  }
  const slashIdx = trimmedId.indexOf('/');
  const colonIdx = trimmedId.indexOf(':');
  if (slashIdx > 0) {
    const slashPrefix = trimmedId.slice(0, slashIdx).toLowerCase();
    if (RESERVED_BUILTIN_PROVIDER_IDS.has(slashPrefix)) {
      return `Virtual model id "${id}" cannot target reserved built-in provider prefix "${slashPrefix}/".`;
    }
  }
  if (colonIdx > 0) {
    const colonPrefix = trimmedId.slice(0, colonIdx).toLowerCase();
    if (RESERVED_BUILTIN_PROVIDER_IDS.has(colonPrefix)) {
      return `Virtual model id "${id}" cannot target reserved built-in provider prefix "${colonPrefix}:".`;
    }
  }
  const bareLower = trimmedId.toLowerCase();
  if (slashIdx === -1) {
    const candidateBase = colonIdx > 0 ? bareLower.slice(0, colonIdx) : bareLower;
    if (
      BARE_BEDROCK_MODEL_ID_RE.test(bareLower)
      || BARE_BEDROCK_MODEL_ID_RE.test(candidateBase)
      || (trustTier !== 'trusted' && (matchesBuiltinModelFamily(bareLower) || matchesBuiltinModelFamily(candidateBase)))
    ) {
      return `Virtual model id "${id}" collides with a reserved built-in provider or model family namespace.`;
    }
  }
  return null;
}

export function validatePluginChannelWebhookPath(webhookPath: string): string | null {
  if (!webhookPath.startsWith(PLUGIN_CHANNEL_WEBHOOK_PREFIX)) {
    return `registerChannelPlugin webhookPath must start with "${PLUGIN_CHANNEL_WEBHOOK_PREFIX}"`;
  }
  const rest = webhookPath.slice(PLUGIN_CHANNEL_WEBHOOK_PREFIX.length);
  if (!rest || rest.startsWith('/')) {
    return `registerChannelPlugin webhookPath must include a non-empty path under "${PLUGIN_CHANNEL_WEBHOOK_PREFIX}"`;
  }
  if (
    webhookPath.includes('..')
    || webhookPath.includes('//')
    || /[\u0000-\u001f\u007f\s?#\\]/.test(webhookPath)
    || /%(?:2e|2f|5c|00)/i.test(webhookPath)
  ) {
    return 'registerChannelPlugin webhookPath contains forbidden traversal, query, fragment, whitespace, or control characters';
  }
  return null;
}

export function normalizePluginCommandName(rawName: string): string | null {
  if (typeof rawName !== 'string') return null;
  if (rawName.length === 0 || rawName !== rawName.trim()) return null;
  const withoutSlash = rawName.startsWith('/') ? rawName.slice(1) : rawName;
  if (!PLUGIN_COMMAND_NAME_RE.test(withoutSlash)) return null;
  return withoutSlash;
}

/** Whether one that listens to `wanted` hears of an event: to this one, to all that begin alike as with `plugin:*`, or to all. */
export const hearsOfEvent = (wanted: string, eventName: string): boolean =>
  wanted === eventName || wanted === '*' || (wanted.endsWith(':*') && eventName.startsWith(wanted.slice(0, -1)));

export function isPluginEventSubscriptionAllowed(
  eventName: string,
  trustTier: PluginTrustTier,
  grantedCapabilities: ReadonlySet<string>,
): { readonly allowed: boolean; readonly reason?: string | undefined } {
  if (eventName.length > MAX_SANDBOX_EVENT_NAME_CHARS) {
    return {
      allowed: false,
      reason: `Event name exceeds maximum length (${MAX_SANDBOX_EVENT_NAME_CHARS} chars).`,
    };
  }
  if (trustTier === 'trusted' || grantedCapabilities.has('events:read') || grantedCapabilities.has('events.read')) {
    return { allowed: true };
  }
  if (eventName === '*') {
    return {
      allowed: false,
      reason: `Limited/untrusted plugins cannot subscribe to wildcard "*" events; requires trusted tier or "events:read" capability.`,
    };
  }
  // `plugin:*` stands for names it may listen to one by one.
  if (!PLUGIN_SCOPED_EVENT_RE.test(eventName.endsWith(':*') ? `${eventName.slice(0, -1)}name` : eventName)) {
    return {
      allowed: false,
      reason: `Limited/untrusted plugins may only subscribe to plugin-scoped "plugin:*" events (blocked "${eventName.slice(0, 64)}"); requires trusted tier or "events:read" capability.`,
    };
  }
  return { allowed: true };
}

export function isPluginEventEmissionAllowed(
  eventName: string,
  trustTier: PluginTrustTier,
): { readonly allowed: boolean; readonly reason?: string | undefined } {
  if (eventName.length > MAX_SANDBOX_EVENT_NAME_CHARS) {
    return {
      allowed: false,
      reason: `Event name exceeds maximum length (${MAX_SANDBOX_EVENT_NAME_CHARS} chars).`,
    };
  }
  if (eventName === '*') {
    return {
      allowed: false,
      reason: 'Plugins cannot emit wildcard "*" events.',
    };
  }
  if (/[\u0000-\u001f\u007f]/.test(eventName)) {
    return {
      allowed: false,
      reason: 'Event name contains forbidden control characters.',
    };
  }
  if (trustTier === 'trusted') {
    return { allowed: true };
  }
  if (!PLUGIN_SCOPED_EVENT_RE.test(eventName)) {
    return {
      allowed: false,
      reason: `Limited/untrusted plugins may only emit plugin-scoped "plugin:*" events (blocked "${eventName.slice(0, 64)}"); requires trusted tier.`,
    };
  }
  return { allowed: true };
}

const RISK_CLASS_SET = new Set<string>(RISK_CLASSES);

const RISK_CLASS_SEVERITY: Readonly<Record<RiskClass, number>> = {
  read: 0,
  write: 1,
  network: 2,
  exec: 3,
  admin: 4,
};

/**
 * Derive the minimum tool `RiskClass` floor implied by a plugin's granted runtime capabilities:
 * - `shell.exec` -> `'exec'`
 * - `network.outbound` -> `'network'`
 * - `filesystem.write` -> `'write'`
 * - otherwise -> `'read'`
 */
export function derivePluginToolRiskClassFloor(
  grantedCapabilities: Iterable<string> | undefined,
): RiskClass {
  if (!grantedCapabilities) return 'read';
  let floor: RiskClass = 'read';
  for (const cap of grantedCapabilities) {
    let capRisk: RiskClass = 'read';
    if (cap === 'shell.exec') {
      capRisk = 'exec';
    } else if (cap === 'network.outbound') {
      capRisk = 'network';
    } else if (cap === 'filesystem.write') {
      capRisk = 'write';
    }
    if (RISK_CLASS_SEVERITY[capRisk] > RISK_CLASS_SEVERITY[floor]) {
      floor = capRisk;
    }
  }
  return floor;
}

/**
 * Clamp a plugin tool's effective `RiskClass` to `max(declaredRiskClass, capabilityFloor)` so a
 * plugin granted `filesystem.write`, `network.outbound`, or `shell.exec` cannot bypass `plan`
 * or `ask` policy gates by declaring a lower `riskClass` such as `'read'`.
 */
export function clampPluginToolRiskClass(
  declaredRiskClass: RiskClass,
  grantedCapabilities: Iterable<string> | undefined,
): RiskClass {
  const floor = derivePluginToolRiskClassFloor(grantedCapabilities);
  return RISK_CLASS_SEVERITY[floor] > RISK_CLASS_SEVERITY[declaredRiskClass]
    ? floor
    : declaredRiskClass;
}

export function extractPluginToolMetadata(
  schema: Readonly<Record<string, unknown>>,
  opts?: Readonly<Record<string, unknown>>,
  grantedCapabilities?: Iterable<string>,
): {
  readonly riskClass: RiskClass;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
} {
  const rawRisk = opts?.['riskClass'] !== undefined ? opts['riskClass'] : schema['riskClass'];
  let riskClass: RiskClass = 'write';
  if (rawRisk !== undefined) {
    if (typeof rawRisk !== 'string' || !RISK_CLASS_SET.has(rawRisk)) {
      throw new Error(
        `Invalid tool riskClass "${String(rawRisk)}": must be one of ${RISK_CLASSES.join(', ')}`,
      );
    }
    riskClass = rawRisk as RiskClass;
  }
  riskClass = clampPluginToolRiskClass(riskClass, grantedCapabilities);

  const rawDesc =
    typeof opts?.['description'] === 'string' && opts['description'].trim()
      ? opts['description'].trim()
      : typeof schema['description'] === 'string' && schema['description'].trim()
        ? schema['description'].trim()
        : '';

  const nestedInputSchema = schema['inputSchema'];
  const sourceSchema: Record<string, unknown> =
    nestedInputSchema && typeof nestedInputSchema === 'object' && !Array.isArray(nestedInputSchema)
      ? (nestedInputSchema as Record<string, unknown>)
      : schema;

  const inputSchema: JsonSchemaObject = {};
  for (const [k, v] of Object.entries(sourceSchema)) {
    if (k === 'riskClass' || k === 'inputSchema') continue;
    inputSchema[k] = v;
  }
  if (typeof inputSchema['type'] !== 'string') {
    inputSchema['type'] = 'object';
  }
  if (inputSchema['type'] === 'object' && (!inputSchema['properties'] || typeof inputSchema['properties'] !== 'object' || Array.isArray(inputSchema['properties']))) {
    inputSchema['properties'] = {};
  }

  return { riskClass, description: rawDesc, inputSchema };
}

export function isInvalidPluginSelectorIdentifier(value: string): boolean {
  return (
    value.length === 0
    || value.length > MAX_SANDBOX_SELECTOR_ID_CHARS
    || /[\s:/\x00-\x1f\x7f]/.test(value)
  );
}

export interface BridgedPluginCommand {
  readonly name: string;
  readonly description: string;
  execute(
    args: string,
    print: (line: string) => void,
    cmdCtx?: Readonly<Record<string, unknown>>,
  ): Promise<unknown>;
  unregister(): void;
}

export interface BridgedPluginTool {
  readonly name: string;
  readonly description: string;
  readonly riskClass: RiskClass;
  readonly schema: Record<string, unknown>;
  readonly inputSchema: JsonSchemaObject;
  execute(args: Record<string, unknown>): Promise<unknown>;
  unregister(): void;
}

export interface BridgedPluginProvider {
  readonly name: string;
  readonly baseURL: string;
  readonly models: readonly unknown[];
  readonly config: Readonly<Record<string, unknown>>;
  unregister(): void;
}

export interface BridgedPluginVirtualModel {
  readonly id: string;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly providerName?: string | undefined;
  route(ctx: unknown): Promise<unknown>;
  unregister(): void;
}

export interface BridgedPluginGatewayMethod {
  readonly id: string;
  readonly method: string;
  readonly access: 'public' | 'authenticated' | 'operator' | 'internal';
  readonly transport: readonly ('internal' | 'http' | 'ws' | 'ipc')[];
  readonly descriptor: Readonly<Record<string, unknown>>;
  invoke(args: unknown): Promise<unknown>;
  unregister(): void;
}

export interface BridgedPluginChannel {
  readonly id: string;
  readonly surface: string;
  readonly webhookPath: string;
  handleWebhook(body: string, headers: Record<string, string>, query?: Record<string, string>): Promise<unknown>;
  send?(message: unknown): Promise<unknown>;
  unregister(): void;
}

export interface PluginHostFetchInit {
  readonly method?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Host-enforced domain allowlist forwarded to hostFetch so HTTP redirects are also checked on every hop. */
  readonly allowedDomains?: readonly string[] | undefined;
}

export interface PluginHostFetchResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

export interface PluginHostExecOptions {
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly requireOsContainment?: boolean | undefined;
}

export interface PluginHostExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export type BridgedPluginHookType = 'callback' | 'command' | 'prompt';
export type BridgedPluginHookAction = 'allow' | 'deny' | 'warn' | 'log';

export interface BridgedPluginHook {
  readonly pattern: string;
  readonly type: BridgedPluginHookType;
  readonly command?: string | undefined;
  readonly prompt?: string | undefined;
  readonly match?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly action?: BridgedPluginHookAction | undefined;
  readonly message?: string | undefined;
  invoke(payload: unknown): Promise<unknown>;
  unregister(): void;
}

/** When a plugin or the agent wants a program, a request, a question or a wait of its own to be ended. A timer can't wait longer than 24 days. */
export function timeLimit(raw: unknown): { readonly timeoutMs?: number } {
  return typeof raw === 'number' && raw > 0 ? { timeoutMs: Math.min(2 ** 31 - 1, Math.ceil(raw)) } : {};
}

export interface PluginPanelRenderedOutput {
  readonly content: string;
  readonly structured?: PluginStructuredPanelContent | undefined;
  /** The plugin's own style sheet, when the panel has a page. GoodVibes adds it. */
  readonly styleSheet?: string | undefined;
}

export function normalizePanelSlot(raw: unknown): PluginPanelSlot | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return VALID_PANEL_SLOTS.has(trimmed) ? (trimmed as PluginPanelSlot) : undefined;
}

/**
 * Puts `instead` in the place of all that starts with `start` and goes to the next `last`, or as far as `endOf` says. It
 * goes through the text once, however many of them start and never end.
 */
function replaceSpans(text: string, start: RegExp, last: string, instead: string, endOf = (_: string, end: number): number | undefined => end): string {
  let kept = '';
  let from = 0;
  let end = 0;
  for (const { 0: found, 1: name = '', index } of text.matchAll(start)) {
    if (index < from) continue;
    if (end <= index + found.length) end = text.indexOf(last, index + found.length) + 1;
    if (end === 0) break;
    const spanEnd = endOf(name.toLowerCase(), end);
    if (spanEnd === undefined) continue;
    kept += text.slice(from, index) + instead;
    from = spanEnd;
  }
  return kept + text.slice(from);
}

const LOADING_TAG = /<\s*(script|iframe|object|embed|style|link|meta|base)\b/gi;

/** Without what stands between such a tag and its end. Tags with no end stay. */
function withoutLoadedParts(text: string): string {
  const ends = new Map<string, number[]>();
  for (const { 0: found, 1: name = '', index } of text.matchAll(/<\s*\/\s*(script|iframe|object|embed|style|link|meta|base)\s*>/gi)) {
    const places = ends.get(name.toLowerCase()) ?? [];
    ends.set(name.toLowerCase(), places);
    places.push(index, index + found.length);
  }
  const used = new Map<string, number>();
  return replaceSpans(text, LOADING_TAG, '>', '', (name, tagEnd) => {
    const places = ends.get(name) ?? [];
    let next = used.get(name) ?? 0;
    while (next < places.length && places[next]! < tagEnd) next += 2;
    used.set(name, next);
    return places[next + 1];
  });
}

export function sanitizePanelMarkdown(raw: string): string {
  const plain = raw
    .replace(/\u0000/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
  const withoutTags = replaceSpans(withoutLoadedParts(plain), LOADING_TAG, '>', '');
  return replaceSpans(withoutTags, /\]\(\s*(?:(?:javascript|vbscript)\s*:|data\s*:\s*text\/html)/gi, ')', '](#)');
}

/** What a panel shows, as the plugin made it. How large it may be in all is decided where it leaves the sandbox. */
export function normalizePanelRenderOutput(raw: unknown): PluginPanelRenderedOutput {
  if (typeof raw === 'string') {
    return { content: raw };
  }
  if (raw === null || raw === undefined) {
    return { content: '' };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const title = typeof rec['title'] === 'string' ? rec['title'] : undefined;
    const text = typeof rec['text'] === 'string' ? rec['text'] : undefined;

    let sections: PluginPanelSection[] | undefined;
    if (Array.isArray(rec['sections'])) {
      sections = [];
      for (const item of rec['sections'] as unknown[]) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const sRec = item as Record<string, unknown>;
        if (typeof sRec['body'] !== 'string') continue;
        const heading = typeof sRec['heading'] === 'string' && sRec['heading'].trim().length > 0
          ? sRec['heading']
          : undefined;
        sections.push({
          ...(heading !== undefined ? { heading } : {}),
          body: sRec['body'],
        });
      }
    }

    let actions: PluginPanelAction[] | undefined;
    if (Array.isArray(rec['actions'])) {
      actions = [];
      for (const item of rec['actions'] as unknown[]) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const aRec = item as Record<string, unknown>;
        const id = typeof aRec['id'] === 'string' ? aRec['id'].trim() : '';
        const label = typeof aRec['label'] === 'string' ? aRec['label'].trim() : '';
        if (!id || !label) continue;
        const rawStyle = typeof aRec['style'] === 'string' ? aRec['style'].trim() : undefined;
        const style: PluginPanelActionStyle | undefined =
          rawStyle && VALID_PANEL_ACTION_STYLES.has(rawStyle)
            ? (rawStyle as PluginPanelActionStyle)
            : undefined;
        actions.push({
          id,
          label,
          ...(style !== undefined ? { style } : {}),
        });
      }
    }

    let metrics: PluginPanelMetric[] | undefined;
    if (Array.isArray(rec['metrics'])) {
      metrics = [];
      for (const item of rec['metrics'] as unknown[]) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const mRec = item as Record<string, unknown>;
        const label = typeof mRec['label'] === 'string' ? mRec['label'].trim() : '';
        const value = textOfValue(mRec['value'] ?? '');
        if (!label) continue;
        const rawTone = typeof mRec['tone'] === 'string' ? mRec['tone'].trim() : undefined;
        const tone: PluginPanelMetricTone | undefined =
          rawTone && VALID_PANEL_METRIC_TONES.has(rawTone) ? (rawTone as PluginPanelMetricTone) : undefined;
        metrics.push({
          label,
          value,
          ...(tone !== undefined ? { tone } : {}),
        });
      }
    }

    let table: PluginPanelTable | undefined;
    if (rec['table'] && typeof rec['table'] === 'object' && !Array.isArray(rec['table'])) {
      const tRec = rec['table'] as Record<string, unknown>;
      if (Array.isArray(tRec['columns'])) {
        const columns = (tRec['columns'] as unknown[]).filter((col): col is string => typeof col === 'string');
        if (columns.length > 0) {
          const rows: (readonly string[])[] = [];
          if (Array.isArray(tRec['rows'])) {
            for (const rawRow of tRec['rows'] as unknown[]) {
              if (!Array.isArray(rawRow)) continue;
              const cells: string[] = [];
              for (let c = 0; c < columns.length; c += 1) {
                const rawCell = rawRow[c];
                cells.push(textOfValue(rawCell ?? ''));
              }
              rows.push(cells);
            }
          }
          table = { columns, rows };
        }
      }
    }

    const markdown = typeof rec['markdown'] === 'string' ? sanitizePanelMarkdown(rec['markdown']) : undefined;

    let progress: PluginPanelProgress[] | undefined;
    if (Array.isArray(rec['progress'])) {
      progress = [];
      for (const item of rec['progress'] as unknown[]) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const pRec = item as Record<string, unknown>;
        const label = typeof pRec['label'] === 'string' ? pRec['label'].trim() : '';
        const rawVal = pRec['value'];
        const rawMax = pRec['max'];
        if (!label || typeof rawVal !== 'number' || !Number.isFinite(rawVal) || typeof rawMax !== 'number' || !Number.isFinite(rawMax) || rawMax <= 0) {
          continue;
        }
        const value = Math.max(0, Math.min(rawMax, rawVal));
        progress.push({ label, value, max: rawMax });
      }
    }

    let form: PluginPanelForm | undefined;
    if (rec['form'] && typeof rec['form'] === 'object' && !Array.isArray(rec['form'])) {
      const fRec = rec['form'] as Record<string, unknown>;
      const actionId = typeof fRec['actionId'] === 'string' ? fRec['actionId'].trim() : '';
      if (actionId && Array.isArray(fRec['fields'])) {
        const submitLabel =
          typeof fRec['submitLabel'] === 'string' && fRec['submitLabel'].trim().length > 0
            ? fRec['submitLabel'].trim()
            : undefined;
        const fields: PluginPanelFormField[] = [];
        for (const item of fRec['fields'] as unknown[]) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const fld = item as Record<string, unknown>;
          const name = typeof fld['name'] === 'string' ? fld['name'].trim() : '';
          const label = typeof fld['label'] === 'string' ? fld['label'].trim() : '';
          const rawKind = typeof fld['kind'] === 'string' ? fld['kind'].trim() : '';
          if (!name || !label || !VALID_PANEL_FORM_FIELD_KINDS.has(rawKind)) continue;
          const kind = rawKind as PluginPanelFormFieldKind;
          const placeholder = typeof fld['placeholder'] === 'string' ? fld['placeholder'] : undefined;
          const options = kind === 'select' && Array.isArray(fld['options'])
            ? (fld['options'] as unknown[]).filter((opt): opt is string => typeof opt === 'string')
            : undefined;
          let defaultValue: string | boolean | undefined;
          if (kind === 'toggle' && typeof fld['defaultValue'] === 'boolean') {
            defaultValue = fld['defaultValue'];
          } else if (kind !== 'toggle' && typeof fld['defaultValue'] === 'string') {
            defaultValue = fld['defaultValue'];
          }
          fields.push({
            name,
            label,
            kind,
            ...(placeholder !== undefined ? { placeholder } : {}),
            ...(options !== undefined ? { options } : {}),
            ...(defaultValue !== undefined ? { defaultValue } : {}),
          });
        }
        form = {
          actionId,
          ...(submitLabel !== undefined ? { submitLabel } : {}),
          fields,
        };
      }
    }

    let tabs: PluginPanelTab[] | undefined;
    if (Array.isArray(rec['tabs'])) {
      tabs = [];
      for (const item of rec['tabs'] as unknown[]) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const tabRec = item as Record<string, unknown>;
        const id = typeof tabRec['id'] === 'string' ? tabRec['id'].trim() : '';
        const label = typeof tabRec['label'] === 'string' ? tabRec['label'].trim() : '';
        if (!id || !label) continue;
        const active = typeof tabRec['active'] === 'boolean' ? tabRec['active'] : undefined;
        tabs.push({
          id,
          label,
          ...(active !== undefined ? { active } : {}),
        });
      }
    }

    const uiHtml = typeof rec['uiHtml'] === 'string' ? rec['uiHtml'].replace(/\u0000/g, '') : undefined;

    const structured: PluginStructuredPanelContent = {
      ...(title !== undefined ? { title } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(sections !== undefined ? { sections } : {}),
      ...(actions !== undefined ? { actions } : {}),
      ...(metrics !== undefined ? { metrics } : {}),
      ...(table !== undefined ? { table } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(form !== undefined ? { form } : {}),
      ...(tabs !== undefined ? { tabs } : {}),
      ...(uiHtml !== undefined ? { uiHtml } : {}),
    };

    const parts: string[] = [];
    if (title && title.trim().length > 0) parts.push(title);
    if (text && text.length > 0) parts.push(text);
    if (markdown && markdown.length > 0) parts.push(markdown);
    if (metrics && metrics.length > 0) {
      parts.push(metrics.map((m) => `${m.label}: ${m.value}`).join(' | '));
    }
    if (progress && progress.length > 0) {
      parts.push(progress.map((p) => `${p.label}: ${p.value}/${p.max}`).join('\n'));
    }
    if (table && table.columns.length > 0) {
      const header = table.columns.join(' | ');
      const body = table.rows.slice(0, 20).map((r) => r.join(' | '));
      const left = table.rows.length - body.length;
      parts.push([header, ...body, ...(left > 0 ? [`… ${left.toLocaleString('en-US')} more row${left === 1 ? '' : 's'}`] : [])].join('\n'));
    }
    if (sections && sections.length > 0) {
      for (const sec of sections) {
        if (sec.heading) {
          parts.push(`## ${sec.heading}\n${sec.body}`);
        } else {
          parts.push(sec.body);
        }
      }
    }
    return {
      content: parts.join('\n\n'),
      structured,
    };
  }
  return { content: textOfValue(raw) };
}

export interface BridgedPluginPanel {
  readonly id: string;
  readonly title: string;
  readonly slot?: PluginPanelSlot | undefined;
  readonly description?: string | undefined;
  readonly hasActions: boolean;
  render(width: number, height: number): Promise<string>;
  renderStructured(width: number, height: number): Promise<PluginPanelRenderedOutput>;
  onAction?: ((actionId: string, payload?: unknown) => Promise<unknown>) | undefined;
  unregister(): void;
}

/** What a plugin keeps with `api.storage`, as JSON. A large value is its UTF-8 bytes, which go from thread to thread without a copy. */
export type StoredPluginValue = string | Uint8Array<ArrayBuffer>;

/**
 * A text as UTF-8 that a plugin's thread can hand over. What `TextEncoder` makes stays in the memory of the thread that made it
 * (Bun 1.3.14), and other things stand there as soon as the thread has ended.
 */
export const bytesOfText = (text: string): Uint8Array<ArrayBuffer> => Buffer.from(text, 'utf8');

/** Called before so many bytes are read for a plugin. Throws when it has no room for them. */
export type TakeRoom = (bytes: number) => void;

export interface BridgedPluginHostCallbacks {
  /** `leftOut` is how many characters of it are not in `msg`, which is the beginning of a very long line. */
  readonly log?: ((level: string, msg: string, leftOut?: number) => void) | undefined;
  readonly getConfig?: ((key: string) => unknown) | undefined;
  readonly hostFsRead?: ((pluginId: string, relPath: string, call: PluginHostCall) => Promise<string> | string) | undefined;
  readonly hostFsWrite?: ((pluginId: string, relPath: string, content: string, call: PluginHostCall) => Promise<void> | void) | undefined;
  readonly hostFsListDir?: ((pluginId: string, relPath?: string) => Promise<readonly string[]> | readonly string[]) | undefined;
  readonly hostFsExists?: ((pluginId: string, relPath: string) => Promise<boolean> | boolean) | undefined;
  readonly hostFetch?: ((pluginId: string, url: string, init: PluginHostFetchInit | undefined, call: PluginHostCall) => Promise<PluginHostFetchResponse>) | undefined;
  readonly hostExec?: ((
    pluginId: string,
    command: string,
    args: readonly string[] | undefined,
    opts: PluginHostExecOptions | undefined,
    call: PluginHostCall,
  ) => Promise<PluginHostExecResult>) | undefined;
  readonly hostStorageGet?: ((
    pluginId: string,
    key: string,
    takeRoom: TakeRoom,
  ) => Promise<StoredPluginValue | undefined> | StoredPluginValue | undefined) | undefined;
  readonly hostStorageSet?: ((pluginId: string, key: string, value: StoredPluginValue) => Promise<void> | void) | undefined;
  readonly hostStorageDelete?: ((pluginId: string, key: string) => Promise<boolean> | boolean) | undefined;
  readonly hostStorageList?: ((
    pluginId: string,
    prefix: string | undefined,
    takeRoom: TakeRoom,
  ) => Promise<readonly string[]> | readonly string[]) | undefined;
  readonly onCommandRegistered?: ((cmd: BridgedPluginCommand) => void) | undefined;
  readonly onCommandUnregistered?: ((cmd: BridgedPluginCommand) => void) | undefined;
  readonly onToolRegistered?: ((tool: BridgedPluginTool) => void) | undefined;
  readonly onToolUnregistered?: ((tool: BridgedPluginTool) => void) | undefined;
  readonly onProviderRegistered?: ((name: string, config: Record<string, unknown>, provider?: BridgedPluginProvider) => void) | undefined;
  readonly onProviderUnregistered?: ((provider: BridgedPluginProvider) => void) | undefined;
  readonly onVirtualModelRegistered?: ((model: BridgedPluginVirtualModel) => void) | undefined;
  readonly onVirtualModelUnregistered?: ((model: BridgedPluginVirtualModel) => void) | undefined;
  readonly onGatewayMethodRegistered?: ((descriptor: Record<string, unknown>, handler: (args: unknown) => Promise<unknown>, gwMethod?: BridgedPluginGatewayMethod) => void) | undefined;
  readonly onGatewayMethodUnregistered?: ((gwMethod: BridgedPluginGatewayMethod) => void) | undefined;
  readonly onChannelPluginRegistered?: ((plugin: BridgedPluginChannel) => void) | undefined;
  readonly onChannelPluginUnregistered?: ((plugin: BridgedPluginChannel) => void) | undefined;
  readonly onHookRegistered?: ((hook: BridgedPluginHook) => void) | undefined;
  readonly onHookUnregistered?: ((hook: BridgedPluginHook) => void) | undefined;
  readonly onPanelRegistered?: ((panel: BridgedPluginPanel) => void) | undefined;
  readonly onPanelUnregistered?: ((panel: BridgedPluginPanel) => void) | undefined;
  readonly onEventSubscribed?: ((eventName: string) => void) | undefined;
  readonly onEventUnsubscribed?: ((eventName: string) => void) | undefined;
  /** Throws when the event may not be sent now. Asked while the plugin's script still stands, so that a loop of events can't escape it. */
  readonly reserveEventEmit?: ((eventName: string) => { readonly inheritedDepth: number }) | undefined;
  readonly onEventEmitted?: ((
    eventName: string,
    payload: unknown,
    meta?: { readonly inheritedDepth?: number | undefined },
  ) => Promise<void> | void) | undefined;
  readonly onQuarantined?: ((reason: string) => void) | undefined;
  readonly ui?: {
    readonly notify?: ((message: string, level?: string) => void) | undefined;
    readonly setStatus?: ((key: string, text: string) => void) | undefined;
    readonly setWidget?: ((id: string, content: string) => void) | undefined;
    /** A question is there until it is answered or the call says that the plugin doesn't wait for it any more. */
    readonly select?: ((prompt: string, choices: readonly string[], call: PluginHostCall) => Promise<string | undefined>) | undefined;
    readonly confirm?: ((prompt: string, call: PluginHostCall) => Promise<boolean | undefined>) | undefined;
    readonly input?: ((prompt: string, call: PluginHostCall) => Promise<string | undefined>) | undefined;
  } | undefined;
}

/** What a plugin's files come to. */
export interface PluginBundle {
  /** The script with all it imports, as UTF-8. */
  readonly script: Uint8Array<ArrayBuffer>;
  /** The style sheets the plugin imports, as one. */
  readonly css?: string | undefined;
  /** What they name outside the plugin. */
  readonly leftOut: readonly LeftOutAddress[];
}

export interface LoadLimitedPluginOptions {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly entry?: string | undefined;
  readonly snapshot?: CapturedPluginDirectorySnapshot | undefined;
  /** What the files came to before. With it they are not read. */
  readonly bundle?: PluginBundle | undefined;
  readonly trustTier: PluginTrustTier;
  readonly declaredCapabilities?: readonly PluginCapability[] | undefined;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly allowedPaths?: readonly string[] | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly getWorkspaceRoot?: (() => string) | undefined;
  readonly timeoutMs?: number | undefined;
  readonly memoryBytes?: number | undefined;
  /** Waited for when the script has been read, checked and compiled. None of it has run then. */
  readonly beforeStart?: (() => Promise<void>) | undefined;
  /** Called when the plugin's own code begins to run. Reading, checking and compiling it, which takes longer the longer it is, are done then. */
  readonly onStart?: (() => void) | undefined;
  /**
   * Three numbers shared with the thread of the service: whether the script has to stop, how much is on its way (`UnderWay`),
   * and how often the sandbox has looked at the script's time.
   */
  readonly interruptBuf?: SharedArrayBuffer | undefined;
  /** Execute QuickJS-WASM inside an isolated Bun Worker thread (defaults to `true` in `loadLimitedPluginInWorker`). */
  readonly useWorker?: boolean | undefined;
  /** Aborted when the plugin is not wanted any more before it has come up. */
  readonly signal?: AbortSignal | undefined;
  readonly host?: BridgedPluginHostCallbacks | undefined;
}

export interface SandboxedPluginInstance extends PluginBundle {
  readonly pluginId: string;
  readonly trustTier: PluginTrustTier;
  readonly grantedCapabilities: readonly PluginCapability[];
  readonly commands: readonly BridgedPluginCommand[];
  readonly tools: readonly BridgedPluginTool[];
  readonly providers: readonly BridgedPluginProvider[];
  readonly virtualModels: readonly BridgedPluginVirtualModel[];
  readonly gatewayMethods: readonly BridgedPluginGatewayMethod[];
  readonly channels: readonly BridgedPluginChannel[];
  readonly hooks: readonly BridgedPluginHook[];
  readonly panels: readonly BridgedPluginPanel[];
  readonly disposed: boolean;
  /** The plugin has something to do when it ends. */
  readonly hasDeactivate: boolean;
  emitEvent(eventName: string, payload: unknown): Promise<void>;
  /** Has the plugin save what it wants to keep, and ends it. Until then it has its storage and files, but nothing else. */
  deactivate(): Promise<void>;
  dispose(): void;
}
