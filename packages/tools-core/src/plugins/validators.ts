import { RISK_CLASSES, type RiskClass } from '@goodvibes/contracts';
import type { JsonSchemaObject } from '../json-schema.ts';
import type {
  CapturedPluginDirectorySnapshot,
  PluginCapability,
  PluginTrustTier,
} from './trust.ts';

export const MAX_LIMITED_PLUGIN_FILE_BYTES = 2 * 1024 * 1024;
export const LIMITED_PLUGIN_MEMORY_BYTES = 64 * 1024 * 1024;
export const LIMITED_PLUGIN_STACK_BYTES = 256 * 1024;
export const LIMITED_PLUGIN_TIMEOUT_MS = 10_000;
export const DEFAULT_UI_PROMPT_TIMEOUT_MS = 60_000;
export const MAX_UI_PROMPT_WAIT_MS = 65_000;
export const MAX_CHANNEL_WEBHOOK_BODY_BYTES = 1024 * 1024;
export const MAX_SANDBOX_EVENT_DEPTH = 8;
export const MAX_SANDBOX_PENDING_EVENTS = 128;
export const MAX_SANDBOX_EVENTS_PER_WINDOW = 64;
export const SANDBOX_EVENT_WINDOW_MS = 1_000;
export const MAX_SANDBOX_CONCURRENT_UI_PROMPTS = 4;
export const MAX_SANDBOX_UI_PROMPTS_PER_WINDOW = 16;
export const SANDBOX_UI_PROMPT_WINDOW_MS = 10_000;
export const MAX_SANDBOX_CONCURRENT_HOST_CALLS = 32;
export const MAX_SANDBOX_HOST_CALLS_PER_WINDOW = 256;
export const SANDBOX_HOST_CALL_WINDOW_MS = 1_000;
export const MAX_PLUGIN_HOST_FS_BYTES = 2 * 1024 * 1024;
export const MAX_PLUGIN_HOST_FETCH_BYTES = 2 * 1024 * 1024;
export const MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_PLUGIN_HOST_FETCH_TIMEOUT_MS = 10_000;
export const MAX_PLUGIN_HOST_EXEC_BYTES = 512 * 1024;
export const MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS = 30_000;
export const DEFAULT_PLUGIN_HOST_EXEC_TIMEOUT_MS = 10_000;
export const MAX_PANEL_SECTIONS = 64;
export const MAX_PANEL_ACTIONS = 32;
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
// as well as `env:` and `file:` secret references (with optional auth header prefixes), matching NativeAgentDriver/EncryptedSecretsStore.
const SECRET_REF_SCHEME_RE = /(?:^|[\s=:])(?:(?:(?:Bearer|Basic|Token|ApiKey)\s+)?(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):))/i;

export const FORBIDDEN_PLUGIN_FETCH_HEADERS = new Set([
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

export const ALLOWED_PLUGIN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json']);
export const VALID_GATEWAY_ACCESS = new Set(['public', 'authenticated', 'operator', 'internal']);
export const VALID_GATEWAY_TRANSPORTS = new Set(['internal', 'http', 'ws', 'ipc']);
export const VALID_PANEL_ACTION_STYLES = new Set<string>(['default', 'primary', 'danger']);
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
  if (!PLUGIN_SCOPED_EVENT_RE.test(eventName)) {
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

export function extractPluginToolMetadata(
  schema: Readonly<Record<string, unknown>>,
  opts?: Readonly<Record<string, unknown>>,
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
  handleWebhook(body: string, headers: Record<string, string>): Promise<unknown>;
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

export interface PluginPanelSection {
  readonly heading?: string | undefined;
  readonly body: string;
}

export type PluginPanelActionStyle = 'default' | 'primary' | 'danger';

export interface PluginPanelAction {
  readonly id: string;
  readonly label: string;
  readonly style?: PluginPanelActionStyle | undefined;
}

export interface PluginStructuredPanelContent {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly sections?: readonly PluginPanelSection[] | undefined;
  readonly actions?: readonly PluginPanelAction[] | undefined;
}

export type PluginPanelRenderValue = string | PluginStructuredPanelContent;

export interface PluginPanelRenderedOutput {
  readonly content: string;
  readonly structured?: PluginStructuredPanelContent | undefined;
}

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
      for (const item of (rec['sections'] as unknown[]).slice(0, MAX_PANEL_SECTIONS)) {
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
      for (const item of (rec['actions'] as unknown[]).slice(0, MAX_PANEL_ACTIONS)) {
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

    const structured: PluginStructuredPanelContent = {
      ...(title !== undefined ? { title } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(sections !== undefined ? { sections } : {}),
      ...(actions !== undefined ? { actions } : {}),
    };

    const parts: string[] = [];
    if (title && title.trim().length > 0) parts.push(title);
    if (text && text.length > 0) parts.push(text);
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
  return { content: String(raw) };
}

export interface BridgedPluginPanel {
  readonly id: string;
  readonly title: string;
  readonly hasActions: boolean;
  render(width: number, height: number): Promise<string>;
  renderStructured(width: number, height: number): Promise<PluginPanelRenderedOutput>;
  onAction?: ((actionId: string, payload?: unknown) => Promise<unknown>) | undefined;
  unregister(): void;
}

export interface BridgedPluginHostCallbacks {
  readonly log?: ((level: string, msg: string) => void) | undefined;
  readonly getConfig?: ((key: string) => unknown) | undefined;
  readonly hostFsRead?: ((pluginId: string, relPath: string) => Promise<string> | string) | undefined;
  readonly hostFsWrite?: ((pluginId: string, relPath: string, content: string) => Promise<void> | void) | undefined;
  readonly hostFsListDir?: ((pluginId: string, relPath?: string) => Promise<readonly string[]> | readonly string[]) | undefined;
  readonly hostFsExists?: ((pluginId: string, relPath: string) => Promise<boolean> | boolean) | undefined;
  readonly hostFetch?: ((pluginId: string, url: string, init?: PluginHostFetchInit) => Promise<PluginHostFetchResponse>) | undefined;
  readonly hostExec?: ((pluginId: string, command: string, args?: readonly string[], opts?: PluginHostExecOptions) => Promise<PluginHostExecResult>) | undefined;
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
  readonly reserveEventEmit?: ((eventName: string) => { readonly inheritedDepth: number; readonly release: () => void }) | undefined;
  readonly onEventEmitted?: ((
    eventName: string,
    payload: unknown,
    meta?: { readonly inheritedDepth?: number | undefined; readonly preReservedPending?: boolean | undefined },
  ) => Promise<void> | void) | undefined;
  readonly onQuarantined?: ((reason: string) => void) | undefined;
  readonly ui?: {
    readonly notify?: ((message: string, level?: string) => void) | undefined;
    readonly setStatus?: ((key: string, text: string) => void) | undefined;
    readonly setWidget?: ((id: string, content: string) => void) | undefined;
    readonly select?: ((prompt: string, choices: readonly string[]) => Promise<string | undefined>) | undefined;
    readonly confirm?: ((prompt: string) => Promise<boolean>) | undefined;
    readonly input?: ((prompt: string) => Promise<string | undefined>) | undefined;
  } | undefined;
}

export interface LoadLimitedPluginOptions {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly entry?: string | undefined;
  readonly snapshot?: CapturedPluginDirectorySnapshot | undefined;
  readonly trustTier: PluginTrustTier;
  readonly declaredCapabilities?: readonly PluginCapability[] | undefined;
  readonly allowedDomains?: readonly string[] | undefined;
  readonly allowedPaths?: readonly string[] | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly getWorkspaceRoot?: (() => string) | undefined;
  readonly timeoutMs?: number | undefined;
  /** Outer idle-wait timeout ceiling for interactive `api.ui.select/confirm/input` prompts (default `MAX_UI_PROMPT_WAIT_MS` = 65_000ms). */
  readonly uiPromptWaitTimeoutMs?: number | undefined;
  readonly memoryBytes?: number | undefined;
  readonly host?: BridgedPluginHostCallbacks | undefined;
}

export interface SandboxedPluginInstance {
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
  emitEvent(eventName: string, payload: unknown): Promise<void>;
  deactivate(): Promise<void>;
  dispose(): void;
}
