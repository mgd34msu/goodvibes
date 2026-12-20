import { AsyncLocalStorage } from 'node:async_hooks';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Lang, parse as parseAstGrep, type SgNode } from '@ast-grep/napi';
import variant from '@jitl/quickjs-wasmfile-release-sync';
import { RISK_CLASSES, type RiskClass } from '@goodvibes/contracts';
import { assertSafeServiceBaseUrl, isCloudMetadataHost } from '@goodvibes/sandbox';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import type { JsonSchemaObject } from '../json-schema.ts';
import {
  type CapturedPluginDirectorySnapshot,
  type PluginCapability,
  type PluginTrustTier,
  PluginTierRefusalError,
  readRegularFileNoFollow,
  resolveCapabilityManifest,
} from './trust.ts';

/**
 * QuickJS-WASM isolated plugin host for `untrusted` and `limited` plugins,
 * lifted from `main@0793f5bee:platform/plugins/sandbox-worker.ts`.
 *
 * Security invariants:
 * - Zero host `process`, `Bun`, `fs`, `child_process`, `fetch`, or `require` inside VM.
 * - Transitive source pre-validation with `Bun.Transpiler` permits ONLY relative `./`/`../`
 *   imports confined strictly inside `pluginDir` (no bare/node/bun specifiers, no symlink escape).
 * - Heap cap `64 MiB`, stack cap `256 KiB`, per-invocation interrupt deadline (`10s` default).
 * - Prototype-safe value marshaling + stamped `PluginTierRefusalError` sentinel propagation.
 */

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
const MAX_REFUSAL_REGISTRY_ENTRIES = 64;
const MAX_SANDBOX_REGISTRATIONS_PER_SURFACE = 64;
const MAX_SANDBOX_EVENT_SUBSCRIPTIONS = 128;
const MAX_SANDBOX_EVENT_NAME_CHARS = 128;
const MAX_SANDBOX_PANEL_ID_CHARS = 128;
const MAX_SANDBOX_PANEL_TITLE_CHARS = 256;
const MAX_SANDBOX_DESCRIPTION_CHARS = 2_048;

export const PLUGIN_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const PLUGIN_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
export const PLUGIN_PROVIDER_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const PLUGIN_CHANNEL_WEBHOOK_PREFIX = '/api/plugins/channels/';
const PLUGIN_SCOPED_EVENT_RE = /^plugin:[a-zA-Z0-9._:-]{1,121}$/;
// Block ANY non-http(s) external secret URI scheme (`secret://`, `op://`, `goodvibes://`, `vault://`, `aws-sm://`, etc.),
// as well as `env:` and `file:` secret references (with optional auth header prefixes), matching NativeAgentDriver/EncryptedSecretsStore.
const SECRET_REF_SCHEME_RE = /(?:^|[\s=:])(?:(?:(?:Bearer|Basic|Token|ApiKey)\s+)?(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):))/i;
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

function extractPluginToolMetadata(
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

export const ALLOWED_PLUGIN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json']);

const MAX_MARSHAL_DEPTH = 32;
const MAX_SAFE_DUMP_NODES = 4_096;
const MAX_SAFE_DUMP_KEYS = 512;
const MAX_SAFE_DUMP_PROMISE_DEPTH = 8;
const MAX_SAFE_DUMP_STRING_CHARS = 2 * 1024 * 1024;
const MAX_SAFE_DUMP_TOTAL_CHARS = 4 * 1024 * 1024;
const MAX_SAFE_DUMP_KEY_CHARS = 4_096;
const FORBIDDEN_DUMP_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_GATEWAY_ACCESS = new Set(['public', 'authenticated', 'operator', 'internal']);
const VALID_GATEWAY_TRANSPORTS = new Set(['internal', 'http', 'ws', 'ipc']);

/**
 * Instantiate a fresh QuickJS WASM module per plugin execution so every
 * untrusted/limited plugin gets isolated linear memory.
 */
function createIsolatedQuickJsModule(): Promise<QuickJSWASMModule> {
  return newQuickJSWASMModuleFromVariant(variant);
}

function escapesRelativePath(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
}

function isConfinedWithin(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return rel === '' || !escapesRelativePath(rel);
}

function assertNoSymlinksAlongPath(rootReal: string, targetPath: string): string {
  const rel = relative(rootReal, targetPath);
  if (escapesRelativePath(rel)) {
    throw new Error(`Plugin file escapes plugin directory: "${targetPath}"`);
  }
  let cur = rootReal;
  for (const part of rel.split(sep).filter(Boolean)) {
    if (part.toLowerCase() === '.git') {
      throw new Error(`Refused ".git" path segment inside sandboxed plugin directory: "${rel}"`);
    }
    cur = join(cur, part);
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refused symlink inside sandboxed plugin directory: "${rel}"`);
    }
  }
  const resolved = realpathSync(targetPath);
  if (!isConfinedWithin(rootReal, resolved)) {
    throw new Error(`Plugin file escapes plugin directory after realpath: "${rel}"`);
  }
  return resolved;
}

function resolveRelativeImport(rootReal: string, importerReal: string, specifier: string): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Sandboxed plugin import refused: non-relative specifier "${specifier}" is not allowed.`);
  }
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#')) {
    throw new Error(`Sandboxed plugin import refused: illegal characters in specifier "${specifier}".`);
  }
  const base = resolve(dirname(importerReal), specifier);
  const relFromRoot = relative(rootReal, base).split(sep);
  if (
    relFromRoot.some(
      (seg) =>
        seg === 'node_modules'
        || seg.toLowerCase() === '.git'
        || seg.toLowerCase() === '.bundle-grant.json',
    )
  ) {
    throw new Error(`Sandboxed plugin import refused: forbidden path traversal or reserved file in "${specifier}".`);
  }
  const candidates: string[] = [];
  if (ALLOWED_PLUGIN_EXTENSIONS.has(extname(base).toLowerCase())) {
    candidates.push(base);
  } else {
    candidates.push(base);
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(`${base}${ext}`);
    }
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(join(base, `index${ext}`));
    }
  }
  for (const cand of candidates) {
    try {
      const st = statSync(cand);
      if (st.isFile()) {
        const ext = extname(cand).toLowerCase();
        if (!ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
          throw new Error(`Sandboxed plugin import refused: unsupported extension "${ext}"`);
        }
        const safeResolved = assertNoSymlinksAlongPath(rootReal, cand);
        const relPosixLower = relative(rootReal, safeResolved).split(sep).join('/').toLowerCase();
        if (relPosixLower === '.bundle-grant.json' || relPosixLower.endsWith('/.bundle-grant.json')) {
          throw new Error('Sandboxed plugin import refused: ".bundle-grant.json" is reserved and cannot be imported.');
        }
        return safeResolved;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
  }
  throw new Error(`Sandboxed plugin import "${specifier}" could not be resolved inside plugin directory.`);
}

function loaderForExt(ext: string): 'js' | 'jsx' | 'ts' | 'tsx' {
  switch (ext) {
    case '.tsx':
      return 'tsx';
    case '.ts':
      return 'ts';
    case '.jsx':
      return 'jsx';
    default:
      return 'js';
  }
}

function astGrepLangForExt(ext: string): Lang {
  switch (ext) {
    case '.tsx':
    case '.jsx':
      return Lang.Tsx;
    case '.ts':
      return Lang.TypeScript;
    default:
      return Lang.JavaScript;
  }
}

/**
 * Inspect untrusted JS/TS/JSX/TSX source with tree-sitter (`@ast-grep/napi`) BEFORE passing it
 * to `Bun.Transpiler` or `Bun.build` so Bun compile-time import macros (`with { type: "macro" }` /
 * `assert { type: "macro" }`) can NEVER execute inside the host Bun process.
 */
export function assertNoPluginImportMacros(
  source: string,
  ext: string,
  displayPath: string,
  options?: { readonly forbidAllImportsAndExports?: boolean | undefined },
): void {
  const root = parseAstGrep(astGrepLangForExt(ext), source).root();
  const stack: SgNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const kind = String(node.kind());
    if (kind === 'import_attribute' || kind === 'import_assertion') {
      throw new Error(
        `Sandboxed source "${displayPath}" refused: import attributes/macros ("${node.text().slice(0, 64)}") are not allowed.`,
      );
    }
    if (kind === 'ERROR' || kind === 'MISSING') {
      throw new Error(
        `Sandboxed source "${displayPath}" refused: syntax error or unsupported construct near "${node.text().slice(0, 64)}".`,
      );
    }
    if (options?.forbidAllImportsAndExports && (kind === 'import_statement' || kind === 'export_statement')) {
      throw new Error('Codemode scripts cannot contain import or export declarations.');
    }
    if (kind === 'call_expression') {
      const callee = node.child(0);
      if (callee && String(callee.kind()) === 'import') {
        if (options?.forbidAllImportsAndExports) {
          throw new Error('Codemode scripts cannot contain import or export declarations.');
        }
        const argsNode = node.child(1);
        const namedArgs = argsNode ? argsNode.children().filter((c) => c.isNamed()) : [];
        if (namedArgs.length !== 1 || String(namedArgs[0]?.kind()) !== 'string') {
          throw new Error(
            `Sandboxed source "${displayPath}" refused: dynamic import() with attributes or non-literal specifier is not allowed.`,
          );
        }
      }
    }
    const children = node.children();
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]!);
    }
  }
}

const VIRTUAL_PLUGIN_ROOT = '/plugin';
const MAX_SANDBOX_SELECTOR_ID_CHARS = 128;

function isInvalidPluginSelectorIdentifier(value: string): boolean {
  return (
    value.length === 0
    || value.length > MAX_SANDBOX_SELECTOR_ID_CHARS
    || /[\s:/\x00-\x1f\x7f]/.test(value)
  );
}

function resolveSnapshotRelativeImport(
  snapshot: CapturedPluginDirectorySnapshot,
  importerRelPosix: string,
  specifier: string,
): string {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) {
    throw new Error(`Sandboxed plugin import refused: non-relative specifier "${specifier}" is not allowed.`);
  }
  if (specifier.includes('\0') || specifier.includes('?') || specifier.includes('#')) {
    throw new Error(`Sandboxed plugin import refused: illegal characters in specifier "${specifier}".`);
  }
  const importerDir = posix.dirname(importerRelPosix);
  const rawBase = posix.normalize(importerDir === '.' ? specifier : posix.join(importerDir, specifier));
  const base = rawBase.replace(/^\.\//, '');
  if (
    !base
    || base === '..'
    || base.startsWith('../')
    || base.startsWith('/')
  ) {
    throw new Error(`Plugin file escapes plugin directory: "${specifier}"`);
  }
  const segs = base.split('/');
  if (
    segs.some(
      (seg) =>
        seg === 'node_modules'
        || seg.toLowerCase() === '.git'
        || seg.toLowerCase() === '.bundle-grant.json',
    )
  ) {
    throw new Error(`Sandboxed plugin import refused: forbidden path traversal or reserved file in "${specifier}".`);
  }
  const candidates: string[] = [];
  if (ALLOWED_PLUGIN_EXTENSIONS.has(posix.extname(base).toLowerCase())) {
    candidates.push(base);
  } else {
    candidates.push(base);
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(`${base}${ext}`);
    }
    for (const ext of ALLOWED_PLUGIN_EXTENSIONS) {
      candidates.push(posix.join(base, `index${ext}`));
    }
  }
  for (const cand of candidates) {
    if (Object.hasOwn(snapshot.files, cand) || Object.hasOwn(snapshot.fileContents, cand)) {
      const ext = posix.extname(cand).toLowerCase();
      if (!ALLOWED_PLUGIN_EXTENSIONS.has(ext)) {
        throw new Error(`Sandboxed plugin import refused: unsupported extension "${ext}"`);
      }
      const lower = cand.toLowerCase();
      if (lower === '.bundle-grant.json' || lower.endsWith('/.bundle-grant.json')) {
        throw new Error('Sandboxed plugin import refused: ".bundle-grant.json" is reserved and cannot be imported.');
      }
      if (!Object.hasOwn(snapshot.fileContents, cand)) {
        throw new Error(`Plugin file "${cand}" exceeds snapshot capture limit or was not captured.`);
      }
      return cand;
    }
  }
  throw new Error(`Sandboxed plugin import "${specifier}" could not be resolved inside plugin directory.`);
}

/**
 * Pre-validate entry and all transitive relative imports inside `pluginDir`, then bundle in-memory
 * to CommonJS (`target: 'browser'`, `env: 'disable'`) exclusively from the validated source cache
 * using synthetic virtual paths (`/plugin/...`) so host paths are never inlined into plugin bundles.
 */
export async function bundleLimitedPluginSource(
  pluginDir: string,
  entryRelativePath = 'index.js',
  options?: { readonly snapshot?: CapturedPluginDirectorySnapshot | undefined },
): Promise<{ readonly code: string; readonly files: readonly string[] }> {
  const rootReal = realpathSync(resolve(pluginDir));
  const snapshot = options?.snapshot;
  if (snapshot && resolve(snapshot.rootRealpath) !== resolve(rootReal)) {
    throw new Error('Captured plugin snapshot root does not match plugin directory.');
  }

  const normEntry = posix.normalize(entryRelativePath.replaceAll('\\', '/')).replace(/^\.\//, '');
  if (
    !normEntry
    || normEntry.startsWith('/')
    || normEntry === '..'
    || normEntry.startsWith('../')
    || normEntry.includes('\0')
    || normEntry.split('/').some((seg) => seg === '..' || seg === 'node_modules' || seg.toLowerCase() === '.git')
  ) {
    throw new Error(`Unsafe plugin entry path: "${entryRelativePath}"`);
  }

  const entryExt = posix.extname(normEntry).toLowerCase();
  if (!ALLOWED_PLUGIN_EXTENSIONS.has(entryExt)) {
    throw new Error(`Unsupported plugin entry extension "${entryExt}"`);
  }

  const virtualSourceCache = new Map<string, string>();
  const validatedVirtualFiles = new Set<string>();
  const relPosixList: string[] = [];
  const toVirtualPath = (relPosix: string): string => `${VIRTUAL_PLUGIN_ROOT}/${relPosix}`;
  const fromVirtualPath = (vPath: string): string =>
    vPath.startsWith(`${VIRTUAL_PLUGIN_ROOT}/`) ? vPath.slice(VIRTUAL_PLUGIN_ROOT.length + 1) : vPath;

  if (snapshot) {
    if (!Object.hasOwn(snapshot.files, normEntry)) {
      throw new Error(`Plugin entry file "${normEntry}" not found in verified directory snapshot.`);
    }
    const queue: string[] = [normEntry];
    while (queue.length > 0) {
      const relPosix = queue.shift()!;
      const vPath = toVirtualPath(relPosix);
      if (virtualSourceCache.has(vPath)) continue;
      const bytes = snapshot.fileContents[relPosix];
      if (!bytes) {
        throw new Error(`Plugin file "${relPosix}" exceeds ${MAX_LIMITED_PLUGIN_FILE_BYTES} byte limit or was not captured in snapshot.`);
      }
      if (bytes.byteLength > MAX_LIMITED_PLUGIN_FILE_BYTES) {
        throw new Error(`Plugin file "${relPosix}" exceeds ${MAX_LIMITED_PLUGIN_FILE_BYTES} byte limit.`);
      }
      const source = bytes.toString('utf8');
      const ext = posix.extname(relPosix).toLowerCase();
      if (ext !== '.json') {
        // AST-validate BEFORE Bun.Transpiler or Bun.build ever sees untrusted plugin source.
        assertNoPluginImportMacros(source, ext, relPosix);
      }
      virtualSourceCache.set(vPath, source);
      validatedVirtualFiles.add(vPath);
      relPosixList.push(relPosix);
      if (ext === '.json') continue;

      const transpiler = new Bun.Transpiler({
        loader: loaderForExt(ext),
        target: 'browser',
        macro: {},
      });
      const imports = transpiler.scanImports(source);
      for (const imp of imports) {
        const targetRel = resolveSnapshotRelativeImport(snapshot, relPosix, imp.path);
        const targetVPath = toVirtualPath(targetRel);
        if (!virtualSourceCache.has(targetVPath)) queue.push(targetRel);
      }
    }
  } else {
    const entryAbs = resolve(rootReal, entryRelativePath);
    const entryReal = assertNoSymlinksAlongPath(rootReal, entryAbs);
    const queue: string[] = [entryReal];
    while (queue.length > 0) {
      const file = queue.shift()!;
      const relPosix = relative(rootReal, file).split(sep).join('/');
      const vPath = toVirtualPath(relPosix);
      if (virtualSourceCache.has(vPath)) continue;
      const bytes = readRegularFileNoFollow(file, MAX_LIMITED_PLUGIN_FILE_BYTES);
      const source = bytes.toString('utf8');
      const ext = extname(file).toLowerCase();
      if (ext !== '.json') {
        // AST-validate BEFORE Bun.Transpiler or Bun.build ever sees untrusted plugin source.
        assertNoPluginImportMacros(source, ext, relPosix);
      }
      virtualSourceCache.set(vPath, source);
      validatedVirtualFiles.add(vPath);
      relPosixList.push(relPosix);
      if (ext === '.json') continue;

      const transpiler = new Bun.Transpiler({
        loader: loaderForExt(ext),
        target: 'browser',
        macro: {},
      });
      const imports = transpiler.scanImports(source);
      for (const imp of imports) {
        const target = resolveRelativeImport(rootReal, file, imp.path);
        const targetRel = relative(rootReal, target).split(sep).join('/');
        if (!virtualSourceCache.has(toVirtualPath(targetRel))) queue.push(target);
      }
    }
  }

  const virtualEntry = toVirtualPath(normEntry);
  const virtualFilesMap: Record<string, string> = {};
  for (const [vPath, contents] of virtualSourceCache.entries()) {
    virtualFilesMap[vPath] = contents;
  }

  const resolveVirtualImport = (importerVPath: string, specifier: string): string => {
    const importerRel = fromVirtualPath(importerVPath);
    if (snapshot) {
      return toVirtualPath(resolveSnapshotRelativeImport(snapshot, importerRel, specifier));
    }
    const importerReal = resolve(rootReal, importerRel);
    const resolvedReal = resolveRelativeImport(rootReal, importerReal, specifier);
    const resolvedRel = relative(rootReal, resolvedReal).split(sep).join('/');
    return toVirtualPath(resolvedRel);
  };

  const built = await Bun.build({
    entrypoints: [virtualEntry],
    files: virtualFilesMap,
    format: 'cjs',
    target: 'browser',
    env: 'disable',
    plugins: [
      {
        name: 'goodvibes-confined-plugin-cache',
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if ((args.kind as string) === 'macro') {
              throw new Error(`Sandboxed plugin import macro refused: "${args.path}"`);
            }
            if (args.path === virtualEntry) {
              return { path: virtualEntry, namespace: 'confined' };
            }
            const importer = args.importer || virtualEntry;
            const resolved = resolveVirtualImport(importer, args.path);
            return { path: resolved, namespace: 'confined' };
          });
          build.onLoad({ filter: /.*/, namespace: 'confined' }, (args) => {
            const contents = virtualSourceCache.get(args.path);
            if (contents === undefined || !validatedVirtualFiles.has(args.path)) {
              throw new Error(`Unvalidated plugin source requested: "${args.path}"`);
            }
            const ext = posix.extname(args.path).toLowerCase();
            return {
              contents,
              loader: ext === '.json' ? 'json' : loaderForExt(ext),
            };
          });
        },
      },
    ],
  });

  if (!built.success || built.outputs.length === 0) {
    const msgs = built.logs.map((l) => l.message).join('; ');
    throw new Error(`Failed to bundle sandboxed plugin: ${msgs || 'unknown build error'}`);
  }
  const code = await built.outputs[0]!.text();
  return { code, files: relPosixList };
}

function assertQuickJsAllocated(ctx: QuickJSContext, handle: QuickJSHandle): QuickJSHandle {
  if (ctx.typeof(handle) === 'unknown') {
    try { handle.dispose(); } catch { /* ignore */ }
    throw new Error('QuickJS allocation failed (out of memory)');
  }
  return handle;
}

function toQuickJsValue(
  ctx: QuickJSContext,
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): QuickJSHandle {
  if (depth > MAX_MARSHAL_DEPTH) return ctx.undefined;
  if (value === undefined) return ctx.undefined;
  if (value === null) return ctx.null;
  if (typeof value === 'boolean') return value ? ctx.true : ctx.false;
  if (typeof value === 'number') return assertQuickJsAllocated(ctx, ctx.newNumber(value));
  if (typeof value === 'string') return assertQuickJsAllocated(ctx, ctx.newString(value));
  if (typeof value !== 'object') return assertQuickJsAllocated(ctx, ctx.newString(String(value)));
  if (seen.has(value)) return ctx.undefined;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const arr = assertQuickJsAllocated(ctx, ctx.newArray());
      try {
        for (let i = 0; i < value.length; i += 1) {
          const item = toQuickJsValue(ctx, value[i], seen, depth + 1);
          try {
            ctx.defineProp(arr, i, { value: item, enumerable: true, configurable: true });
          } finally {
            item.dispose();
          }
        }
        return arr;
      } catch (err) {
        arr.dispose();
        throw err;
      }
    }

    const obj = assertQuickJsAllocated(ctx, ctx.newObject());
    try {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const prop = toQuickJsValue(ctx, v, seen, depth + 1);
        try {
          ctx.defineProp(obj, k, { value: prop, enumerable: true, configurable: true });
        } finally {
          prop.dispose();
        }
      }
      return obj;
    } catch (err) {
      obj.dispose();
      throw err;
    }
  } finally {
    seen.delete(value);
  }
}

interface QuickJsContextInternal {
  readonly uint32Out?: {
    readonly alive?: boolean;
    readonly value?: { typedArray: Uint32Array; readonly ptr: number };
  };
  readonly module?: { readonly HEAPU8?: Uint8Array };
}

/**
 * Re-attach `ctx.uint32Out.value.typedArray` after WASM `memory.grow` detaches
 * its underlying `ArrayBuffer` (prevents `getLength()` returning `undefined` and
 * `getOwnPropertyNames()` hanging/OOMing on `new Uint32Array(buf, ptr, undefined)`).
 */
function ensureQuickJsUint32OutAttached(ctx: QuickJSContext): void {
  const internal = ctx as unknown as QuickJsContextInternal;
  const out = internal.uint32Out;
  const heap = internal.module?.HEAPU8;
  if (!out?.alive || !out.value || !heap) return;
  if (out.value.typedArray.byteLength === 0 || out.value.typedArray.buffer !== heap.buffer) {
    out.value.typedArray = new Uint32Array(heap.buffer, out.value.ptr, 1);
  }
}

function isQuickJsArray(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  intrinsicIsArray?: QuickJSHandle,
): boolean {
  if (intrinsicIsArray && intrinsicIsArray.alive) {
    try {
      const call = ctx.callFunction(intrinsicIsArray, ctx.undefined, handle);
      if (call.error) {
        call.error.dispose();
        return false;
      }
      const result = ctx.sameValue(call.value, ctx.true);
      call.value.dispose();
      return result;
    } catch {
      return false;
    }
  }
  const arrCtor = ctx.getProp(ctx.global, 'Array');
  try {
    if (ctx.typeof(arrCtor) !== 'function') return false;
    const isArrayFn = ctx.getProp(arrCtor, 'isArray');
    try {
      if (ctx.typeof(isArrayFn) !== 'function') return false;
      const call = ctx.callFunction(isArrayFn, arrCtor, handle);
      if (call.error) {
        call.error.dispose();
        return false;
      }
      const result = ctx.sameValue(call.value, ctx.true);
      call.value.dispose();
      return result;
    } finally {
      isArrayFn.dispose();
    }
  } catch {
    return false;
  } finally {
    arrCtor.dispose();
  }
}

interface SafeDumpVmOptions {
  readonly intrinsicIsArray?: QuickJSHandle | undefined;
  readonly checkInterrupted?: (() => boolean) | undefined;
  readonly maxStringChars?: number | undefined;
  readonly maxTotalChars?: number | undefined;
}

function readVmStringLength(ctx: QuickJSContext, handle: QuickJSHandle): number {
  const lenHandle = ctx.getProp(handle, 'length');
  try {
    if (ctx.typeof(lenHandle) === 'number') {
      return ctx.getNumber(lenHandle);
    }
    return -1;
  } finally {
    lenHandle.dispose();
  }
}

function readVmStringBounded(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  budget: { remaining: number; remainingChars: number },
  maxStringChars: number,
): string {
  const strLen = readVmStringLength(ctx, handle);
  if (!Number.isFinite(strLen) || strLen < 0) {
    return '[UnserializableString]';
  }
  if (strLen > maxStringChars) {
    budget.remainingChars = Math.max(0, budget.remainingChars - 32);
    return `[StringTooLarge:${strLen}]`;
  }
  if (strLen > budget.remainingChars) {
    budget.remainingChars = 0;
    return '[MaxBytes]';
  }
  budget.remainingChars -= strLen;
  return ctx.getString(handle);
}

function dumpVmHandleBounded(
  ctx: QuickJSContext,
  handle: QuickJSHandle,
  depth: number,
  ancestors: QuickJSHandle[],
  budget: { remaining: number; remainingChars: number },
  opts?: SafeDumpVmOptions,
): unknown {
  if (opts?.checkInterrupted?.()) {
    throw new Error('Plugin execution timed out');
  }
  if (!handle.alive) return undefined;
  if (budget.remaining <= 0) return '[MaxNodes]';
  budget.remaining -= 1;
  const maxStringChars = opts?.maxStringChars ?? MAX_SAFE_DUMP_STRING_CHARS;

  let current: QuickJSHandle = handle;
  let ownsCurrent = false;
  try {
    for (let pDepth = 0; pDepth < MAX_SAFE_DUMP_PROMISE_DEPTH; pDepth += 1) {
      if (opts?.checkInterrupted?.()) {
        throw new Error('Plugin execution timed out');
      }
      const pState = ctx.getPromiseState(current);
      if ('notAPromise' in pState && pState.notAPromise) break;
      if (pState.type === 'pending') return '[Promise <pending>]';
      if (pState.type === 'fulfilled') {
        if (ownsCurrent && current.alive) current.dispose();
        current = pState.value;
        ownsCurrent = true;
        continue;
      }
      if (pState.type === 'rejected') {
        if (ownsCurrent && current.alive) current.dispose();
        current = pState.error;
        ownsCurrent = true;
        continue;
      }
      break;
    }

    const kind = ctx.typeof(current);
    if (kind === 'unknown' || kind === 'undefined') return undefined;
    if (kind === 'boolean') return ctx.sameValue(current, ctx.true);
    if (kind === 'number') return ctx.getNumber(current);
    if (kind === 'string') return readVmStringBounded(ctx, current, budget, maxStringChars);
    if (kind === 'bigint') {
      const s = ctx.getBigInt(current).toString();
      if (s.length > maxStringChars) {
        budget.remainingChars = Math.max(0, budget.remainingChars - 32);
        return `[StringTooLarge:${s.length}]`;
      }
      if (s.length > budget.remainingChars) {
        budget.remainingChars = 0;
        return '[MaxBytes]';
      }
      budget.remainingChars -= s.length;
      return s;
    }
    if (kind === 'function' || kind === 'symbol') return undefined;
    if (ctx.sameValue(current, ctx.null)) return null;
    if (depth >= MAX_MARSHAL_DEPTH) return '[MaxDepth]';

    for (const anc of ancestors) {
      if (ctx.sameValue(anc, current)) return '[Circular]';
    }

    ancestors.push(current);
    try {
      if (isQuickJsArray(ctx, current, opts?.intrinsicIsArray)) {
        ensureQuickJsUint32OutAttached(ctx);
        const rawLen = ctx.getLength(current) ?? 0;
        const len = Math.min(rawLen, MAX_SAFE_DUMP_KEYS);
        const out: unknown[] = [];
        for (let i = 0; i < len; i += 1) {
          if (opts?.checkInterrupted?.()) {
            throw new Error('Plugin execution timed out');
          }
          if (budget.remaining <= 0) {
            out.push('[MaxNodes]');
            break;
          }
          const elem = ctx.getProp(current, i);
          try {
            out.push(dumpVmHandleBounded(ctx, elem, depth + 1, ancestors, budget, opts));
          } finally {
            elem.dispose();
          }
        }
        return out;
      }

      const out: Record<string, unknown> = {};
      ensureQuickJsUint32OutAttached(ctx);
      const namesRes = ctx.getOwnPropertyNames(current, { strings: true, numbersAsStrings: true, onlyEnumerable: true });
      let enumeratedCount = 0;
      if (namesRes.error) {
        namesRes.error.dispose();
        if (opts?.checkInterrupted?.()) {
          throw new Error('Plugin execution timed out');
        }
      } else {
        try {
          const keys = namesRes.value;
          const limit = Math.min(keys.length, MAX_SAFE_DUMP_KEYS);
          for (let i = 0; i < limit; i += 1) {
            if (opts?.checkInterrupted?.()) {
              throw new Error('Plugin execution timed out');
            }
            if (budget.remaining <= 0 || budget.remainingChars <= 0) break;
            const keyStr = readVmStringBounded(ctx, keys[i]!, budget, Math.min(maxStringChars, MAX_SAFE_DUMP_KEY_CHARS));
            if (FORBIDDEN_DUMP_KEYS.has(keyStr) || keyStr.startsWith('[StringTooLarge:') || keyStr === '[MaxBytes]') continue;
            enumeratedCount += 1;
            const propVal = ctx.getProp(current, keyStr);
            try {
              const dumpedVal = dumpVmHandleBounded(ctx, propVal, depth + 1, ancestors, budget, opts);
              Object.defineProperty(out, keyStr, {
                value: dumpedVal,
                enumerable: true,
                writable: true,
                configurable: true,
              });
            } finally {
              propVal.dispose();
            }
          }
        } finally {
          namesRes.dispose();
        }
      }

      if (enumeratedCount === 0) {
        if (opts?.checkInterrupted?.()) {
          throw new Error('Plugin execution timed out');
        }
        const msgH = ctx.getProp(current, 'message');
        try {
          const nameH = ctx.getProp(current, 'name');
          try {
            const hasMsg = ctx.typeof(msgH) === 'string';
            const hasName = ctx.typeof(nameH) === 'string';
            if (hasMsg || hasName) {
              if (hasName) out['name'] = readVmStringBounded(ctx, nameH, budget, Math.min(maxStringChars, 256));
              if (hasMsg) out['message'] = readVmStringBounded(ctx, msgH, budget, Math.min(maxStringChars, 16_384));
            }
          } finally {
            nameH.dispose();
          }
        } finally {
          msgH.dispose();
        }
      }
      return out;
    } finally {
      ancestors.pop();
    }
  } finally {
    if (ownsCurrent && current.alive) current.dispose();
  }
}

function safeDumpVm(ctx: QuickJSContext, handle: QuickJSHandle, opts?: SafeDumpVmOptions): unknown {
  if (opts?.checkInterrupted?.()) {
    throw new Error('Plugin execution timed out');
  }
  try {
    const dumped = dumpVmHandleBounded(
      ctx,
      handle,
      0,
      [],
      {
        remaining: MAX_SAFE_DUMP_NODES,
        remainingChars: opts?.maxTotalChars ?? MAX_SAFE_DUMP_TOTAL_CHARS,
      },
      opts,
    );
    if (opts?.checkInterrupted?.()) {
      throw new Error('Plugin execution timed out');
    }
    return dumped;
  } catch (err) {
    if (
      err instanceof WebAssembly.RuntimeError
      || (err instanceof Error && /out of bounds memory access/i.test(err.message))
      || opts?.checkInterrupted?.()
    ) {
      throw err instanceof Error ? err : new Error(String(err));
    }
    return `[Unserializable: ${err instanceof Error ? err.message : String(err)}]`;
  }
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

export function normalizePluginRelativePath(rawPath: string): string | null {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
  const trimmed = rawPath.trim();
  if (trimmed === '') return '.';
  const slashed = trimmed.replaceAll('\\', '/');
  if (slashed.startsWith('/') || /^[a-zA-Z]:/.test(slashed)) return null;
  const normalized = posix.normalize(slashed);
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  if (normalized === '.' || normalized === './') return '.';
  return normalized.replace(/\/+$/, '') || '.';
}

function matchesPluginAllowedPaths(
  norm: string,
  allowedPaths: readonly string[],
): boolean {
  return allowedPaths.some((rawAllowed) => {
    const allowed = normalizePluginRelativePath(rawAllowed);
    if (allowed === null) return false;
    if (allowed === '.') return true;
    return norm === allowed || norm.startsWith(`${allowed}/`);
  });
}

function resolveCanonicalRelativeInWorkspace(
  workspaceRoot: string,
  relPath: string,
  rejectSymlinks: boolean,
): { readonly ok: true; readonly canonicalRel: string } | { readonly ok: false; readonly reason: 'symlink' | 'escape' } {
  let rootReal: string;
  try {
    rootReal = realpathSync(resolve(workspaceRoot));
  } catch {
    return { ok: false, reason: 'escape' };
  }
  const rawParts = relPath.replaceAll('\\', '/').split('/').filter((seg) => seg.length > 0);
  let cur = rootReal;
  let seenMissing = false;
  for (const part of rawParts) {
    if (part === '.') continue;
    if (part === '..') {
      if (seenMissing) return { ok: false, reason: 'escape' };
      const parent = dirname(cur);
      const back = relative(rootReal, parent);
      if (back === '..' || back.startsWith(`..${sep}`) || back.startsWith('../') || isAbsolute(back)) {
        return { ok: false, reason: 'escape' };
      }
      cur = parent;
      continue;
    }
    cur = join(cur, part);
    if (seenMissing) continue;
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        seenMissing = true;
        continue;
      }
      return { ok: false, reason: 'escape' };
    }
    if (st.isSymbolicLink()) {
      if (rejectSymlinks) {
        return { ok: false, reason: 'symlink' };
      }
      try {
        cur = realpathSync(cur);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          return { ok: false, reason: 'symlink' };
        }
        return { ok: false, reason: 'escape' };
      }
      const checkRel = relative(rootReal, cur);
      if (checkRel === '..' || checkRel.startsWith(`..${sep}`) || checkRel.startsWith('../') || isAbsolute(checkRel)) {
        return { ok: false, reason: 'escape' };
      }
    }
  }
  const finalRel = relative(rootReal, cur).replaceAll('\\', '/');
  if (finalRel === '..' || finalRel.startsWith('../') || isAbsolute(finalRel)) {
    return { ok: false, reason: 'escape' };
  }
  return { ok: true, canonicalRel: finalRel === '' ? '.' : finalRel };
}

export function assertPluginAllowedPath(
  pluginId: string,
  relPath: string,
  allowedPaths: readonly string[] | undefined,
  trustTier: PluginTrustTier,
  capability: 'filesystem.read' | 'filesystem.write' = 'filesystem.read',
  workspaceRoot?: string,
): string {
  const norm = normalizePluginRelativePath(relPath);
  if (norm === null) {
    throw new PluginTierRefusalError(
      `Plugin "${pluginId}" is not allowed to access path "${relPath}" (invalid or escaping relative path).`,
      capability,
      trustTier,
    );
  }
  const hasAllowlist = Boolean(allowedPaths && allowedPaths.length > 0);
  if (hasAllowlist && !matchesPluginAllowedPaths(norm, allowedPaths!)) {
    throw new PluginTierRefusalError(
      `Plugin "${pluginId}" is not allowed to access path "${relPath}" (outside allowedPaths).`,
      capability,
      trustTier,
    );
  }
  if (workspaceRoot) {
    const resolved = resolveCanonicalRelativeInWorkspace(
      workspaceRoot,
      relPath,
      capability === 'filesystem.write',
    );
    if (!resolved.ok) {
      throw new PluginTierRefusalError(
        resolved.reason === 'symlink'
          ? `Plugin "${pluginId}" refused symlink traversal on path "${relPath}".`
          : `Plugin "${pluginId}" is not allowed to access path "${relPath}" (escapes workspace).`,
        capability,
        trustTier,
      );
    }
    if (hasAllowlist && !matchesPluginAllowedPaths(resolved.canonicalRel, allowedPaths!)) {
      throw new PluginTierRefusalError(
        `Plugin "${pluginId}" is not allowed to access path "${relPath}" (resolved target "${resolved.canonicalRel}" outside allowedPaths).`,
        capability,
        trustTier,
      );
    }
    return resolved.canonicalRel;
  }
  return norm;
}

export function isPluginDomainAllowed(hostname: string, allowedDomains: readonly string[]): boolean {
  const normHost = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!normHost) return false;
  return allowedDomains.some((rawDomain) => {
    const d = rawDomain.trim().toLowerCase().replace(/\.+$/, '');
    if (!d) return false;
    if (d.startsWith('*.')) {
      const base = d.slice(2);
      return Boolean(base) && (normHost === base || normHost.endsWith(`.${base}`));
    }
    return normHost === d;
  });
}

export function assertPluginAllowedDomain(
  pluginId: string,
  rawUrl: string,
  allowedDomains: readonly string[] | undefined,
): void {
  if (!allowedDomains || allowedDomains.length === 0) return;
  let hostname: string;
  try {
    hostname = new URL(rawUrl.trim()).hostname.toLowerCase().replace(/\.+$/, '');
  } catch {
    throw new Error(`Invalid fetch URL: "${rawUrl}"`);
  }
  if (!isPluginDomainAllowed(hostname, allowedDomains)) {
    throw new PluginTierRefusalError(
      `Plugin "${pluginId}" is not permitted to fetch domain "${hostname}" (outside allowedDomains).`,
      'network.outbound',
      'trusted',
    );
  }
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

const VALID_PANEL_ACTION_STYLES = new Set<string>(['default', 'primary', 'danger']);
const VALID_HOOK_ACTIONS = new Set<string>(['allow', 'deny', 'warn', 'log']);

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

/**
 * Load and execute a `untrusted` or `limited` plugin inside an isolated QuickJS-WASM VM.
 */
export async function loadLimitedPluginInSandbox(
  options: LoadLimitedPluginOptions,
): Promise<SandboxedPluginInstance> {
  const capRes = resolveCapabilityManifest(options.declaredCapabilities, options.trustTier);
  if (!capRes.allowedToStart) {
    throw new PluginTierRefusalError(
      `Plugin "${options.pluginId}" declares high-risk capabilities (${capRes.highRiskWithheld.join(', ')}) unavailable at tier "${options.trustTier}".`,
      capRes.highRiskWithheld[0]!,
      'trusted',
    );
  }
  const grantedSet = new Set<PluginCapability>(capRes.granted);
  const { code } = await bundleLimitedPluginSource(
    options.pluginDir,
    options.entry ?? 'index.js',
    options.snapshot ? { snapshot: options.snapshot } : undefined,
  );

  const qjs = await createIsolatedQuickJsModule();
  const runtime = qjs.newRuntime();
  runtime.setMemoryLimit(options.memoryBytes ?? LIMITED_PLUGIN_MEMORY_BYTES);
  runtime.setMaxStackSize(LIMITED_PLUGIN_STACK_BYTES);

  const timeoutMs = Math.max(1, options.timeoutMs ?? LIMITED_PLUGIN_TIMEOUT_MS);
  const cpuWindowMs = Math.max(60_000, timeoutMs * 6);
  const pluginWindowCpuBudgetMs = timeoutMs * 2;
  const detachedWindowCpuBudgetMs = timeoutMs;
  const maxUiPromptWaitMs = Math.max(
    1,
    Math.floor(options.uiPromptWaitTimeoutMs ?? MAX_UI_PROMPT_WAIT_MS),
  );
  const maxHostIoWaitMs = Math.max(timeoutMs, MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS + 5_000);
  let disposed = false;
  let cpuQuarantined = false;
  let cpuQuarantineReason: string | undefined;
  let activeDeadline = 0;
  let deadlineTripped = false;
  let activeUiPromptWaits = 0;
  let activeHostIoWaits = 0;
  const waitStateListeners = new Set<() => void>();

  interface ActiveCpuBudget {
    readonly getRemainingMs: () => number;
    readonly onBurn: (burnedMs: number, tripped: boolean) => void;
  }
  const activeCpuBudgets = new Set<ActiveCpuBudget>();

  interface CpuBurnSample {
    readonly at: number;
    readonly ms: number;
  }
  const windowCpuEntries: CpuBurnSample[] = [];
  const detachedCpuEntries: CpuBurnSample[] = [];
  let windowCpuTotalMs = 0;
  let detachedCpuTotalMs = 0;

  const pruneCpuWindow = (now: number): void => {
    const cutoff = now - cpuWindowMs;
    while (windowCpuEntries.length > 0 && windowCpuEntries[0]!.at <= cutoff) {
      windowCpuTotalMs = Math.max(0, windowCpuTotalMs - windowCpuEntries.shift()!.ms);
    }
    while (detachedCpuEntries.length > 0 && detachedCpuEntries[0]!.at <= cutoff) {
      detachedCpuTotalMs = Math.max(0, detachedCpuTotalMs - detachedCpuEntries.shift()!.ms);
    }
  };

  const getRemainingWindowCpuMs = (now: number): number => {
    pruneCpuWindow(now);
    return Math.max(0, pluginWindowCpuBudgetMs - windowCpuTotalMs);
  };

  const getRemainingDetachedCpuMs = (now: number): number => {
    pruneCpuWindow(now);
    return Math.max(
      0,
      Math.min(detachedWindowCpuBudgetMs - detachedCpuTotalMs, pluginWindowCpuBudgetMs - windowCpuTotalMs),
    );
  };

  const recordCpuBurn = (now: number, ms: number, isDetached: boolean): void => {
    if (ms <= 0) return;
    pruneCpuWindow(now);
    windowCpuEntries.push({ at: now, ms });
    windowCpuTotalMs += ms;
    if (isDetached) {
      detachedCpuEntries.push({ at: now, ms });
      detachedCpuTotalMs += ms;
    }
  };

  const notifyWaitStateChanged = (): void => {
    for (const fn of [...waitStateListeners]) {
      try { fn(); } catch { /* ignore */ }
    }
  };

  let hostOom = false;
  let wasmFault = false;

  const isInterrupted = (): boolean => {
    if (disposed || cpuQuarantined || hostOom) return true;
    if (deadlineTripped) return true;
    if (activeDeadline > 0 && performance.now() >= activeDeadline) {
      deadlineTripped = true;
      return true;
    }
    return false;
  };

  runtime.setInterruptHandler(isInterrupted);

  const ctx = runtime.newContext();
  let intrinsicIsArrayHandle: QuickJSHandle | undefined;
  let intrinsicPromiseThenHandle: QuickJSHandle | undefined;
  const retainedHandles = new Set<QuickJSHandle>();
  const pendingDeferreds = new Map<QuickJSDeferredPromise, (() => void) | undefined>();
  const disposeRejectors = new Set<(err: Error) => void>();
  const refusalRegistry = new Map<string, PluginTierRefusalError>();
  let refusalSeq = 0;

  const dumpVm = (handle: QuickJSHandle): unknown =>
    safeDumpVm(ctx, handle, {
      intrinsicIsArray: intrinsicIsArrayHandle,
      checkInterrupted: isInterrupted,
    });

  // Tamper-resistant bootstrap: lock Promise intrinsics and capture genuine Array.isArray / Promise.prototype.then before guest runs
  {
    const prevD = activeDeadline;
    activeDeadline = performance.now() + timeoutMs;
    deadlineTripped = false;
    try {
      const lockRes = ctx.evalCode(
        `
        Object.defineProperty(globalThis, 'Promise', { value: Promise, writable: false, configurable: false });
        Object.defineProperty(Promise, 'resolve', { value: Promise.resolve, writable: false, configurable: false });
        Object.defineProperty(Promise.prototype, 'constructor', { value: Promise, writable: false, configurable: false });
        Object.defineProperty(Promise, Symbol.species, { value: Promise, writable: false, configurable: false });
        Object.defineProperty(Promise.prototype, 'then', { value: Promise.prototype.then, writable: false, configurable: false });
        `,
        '<bootstrap-lock>',
      );
      if (lockRes.error) {
        const msg = String(safeDumpVm(ctx, lockRes.error));
        lockRes.error.dispose();
        throw new Error(`Plugin sandbox bootstrap lock failed: ${msg}`);
      }
      lockRes.value.dispose();

      const isArrRes = ctx.evalCode('Array.isArray', '<bootstrap-isArray>');
      if (isArrRes.error) {
        isArrRes.error.dispose();
        throw new Error('Plugin sandbox bootstrap failed to capture Array.isArray');
      }
      intrinsicIsArrayHandle = isArrRes.value;

      const thenRes = ctx.evalCode('Promise.prototype.then', '<bootstrap-promise-then>');
      if (thenRes.error) {
        thenRes.error.dispose();
        throw new Error('Plugin sandbox bootstrap failed to capture Promise.prototype.then');
      }
      intrinsicPromiseThenHandle = thenRes.value;
    } catch (err) {
      if (intrinsicIsArrayHandle?.alive) intrinsicIsArrayHandle.dispose();
      if (intrinsicPromiseThenHandle?.alive) intrinsicPromiseThenHandle.dispose();
      ctx.dispose();
      runtime.dispose();
      throw err;
    } finally {
      activeDeadline = prevD;
    }
  }

  /**
   * Allocate an Error inside QuickJS with an own data `message` property via `defineProp`
   * so guest `Error.prototype.message` accessors can never intercept or strip error text,
   * and check allocation handles so OOM never throws across the C-to-host FFI boundary.
   */
  const newSafeError = (message: string): QuickJSHandle | null => {
    if (hostOom || disposed) return null;
    try {
      const errH = ctx.newError();
      if (ctx.typeof(errH) === 'unknown') {
        try { errH.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      const msgH = ctx.newString(message);
      if (ctx.typeof(msgH) === 'unknown') {
        try { msgH.dispose(); } catch { /* ignore */ }
        try { errH.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      try {
        ctx.defineProp(errH, 'message', {
          value: msgH,
          enumerable: false,
          configurable: true,
        });
      } finally {
        msgH.dispose();
      }
      return errH;
    } catch {
      hostOom = true;
      return null;
    }
  };

  const returnSafeError = (message: string): QuickJSHandle | { error: QuickJSHandle } => {
    const errH = newSafeError(message);
    if (!errH) return ctx.undefined;
    return { error: errH };
  };

  const toQuickJsValueNoThrow = (value: unknown): QuickJSHandle => {
    if (hostOom || disposed) return ctx.undefined;
    try {
      return toQuickJsValue(ctx, value);
    } catch {
      hostOom = true;
      return ctx.undefined;
    }
  };

  interface DeferredPromiseInternal {
    readonly handle: QuickJSHandle;
    readonly resolveHandle: QuickJSHandle;
    readonly rejectHandle: QuickJSHandle;
  }

  const newCheckedPromise = (): QuickJSDeferredPromise | null => {
    if (hostOom || disposed) return null;
    let deferred: QuickJSDeferredPromise;
    try {
      deferred = ctx.newPromise();
    } catch {
      hostOom = true;
      return null;
    }
    try {
      const internal = deferred as unknown as DeferredPromiseInternal;
      if (ctx.typeof(internal.handle) === 'unknown') {
        // On OOM, QTS_NewPromiseCapability returns JS_EXCEPTION without initializing
        // resolveHandle/rejectHandle; only dispose the JS_EXCEPTION handle itself.
        try { if (internal.handle.alive) internal.handle.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      if (
        ctx.typeof(internal.resolveHandle) !== 'function'
        || ctx.typeof(internal.rejectHandle) !== 'function'
      ) {
        try { deferred.dispose(); } catch { /* ignore */ }
        hostOom = true;
        return null;
      }
      return deferred;
    } catch {
      hostOom = true;
      return null;
    }
  };

  const stampRefusal = (err: PluginTierRefusalError): QuickJSHandle | null => {
    const token = `[gv-tier-refusal:${++refusalSeq}]`;
    const boundedMsg = err.message.length > 512 ? `${err.message.slice(0, 509)}...` : err.message;
    const boundedCap = err.capability.length > 128 ? err.capability.slice(0, 128) : err.capability;
    const boundedErr =
      boundedMsg === err.message && boundedCap === err.capability
        ? err
        : new PluginTierRefusalError(boundedMsg, boundedCap, err.requiredTier);
    while (refusalRegistry.size >= MAX_REFUSAL_REGISTRY_ENTRIES) {
      const oldest = refusalRegistry.keys().next().value;
      if (oldest === undefined) break;
      refusalRegistry.delete(oldest);
    }
    refusalRegistry.set(token, boundedErr);
    return newSafeError(`${token} ${boundedErr.message}`);
  };

  const rethrowIfStamped = (err: unknown): never => {
    const msg = err instanceof Error ? err.message : String(err);
    const m = /\[gv-tier-refusal:\d+\]/.exec(msg);
    if (m) {
      const orig = refusalRegistry.get(m[0]);
      if (orig) {
        refusalRegistry.delete(m[0]);
        throw orig;
      }
    }
    throw err instanceof Error ? err : new Error(msg);
  };

  const retain = (h: QuickJSHandle): QuickJSHandle => {
    const dup = h.dup();
    retainedHandles.add(dup);
    return dup;
  };

  const release = (h: QuickJSHandle): void => {
    if (retainedHandles.delete(h)) {
      try { h.dispose(); } catch { /* already disposed */ }
    }
  };

  const cancelPendingDeferreds = (): void => {
    for (const [def, releaseWait] of [...pendingDeferreds.entries()]) {
      pendingDeferreds.delete(def);
      try { releaseWait?.(); } catch { /* ignore */ }
      try { def.dispose(); } catch { /* disposed or OOM */ }
    }
  };

  let disposeImpl: (() => void) | undefined;

  const quarantineOnCpuExhaustion = (reason: string): void => {
    if (cpuQuarantined && disposed) return;
    cpuQuarantined = true;
    cpuQuarantineReason = reason;
    deadlineTripped = true;
    options.host?.log?.('error', reason);
    const err = new Error(reason);
    for (const reject of [...disposeRejectors]) {
      try { reject(err); } catch { /* ignore */ }
    }
    disposeRejectors.clear();
    cancelPendingDeferreds();
    disposeImpl?.();
    try {
      options.host?.onQuarantined?.(reason);
    } catch {
      /* ignore host quarantine callback errors */
    }
  };

  const drainJobs = (): void => {
    if (disposed || cpuQuarantined) return;
    const prevDeadline = activeDeadline;
    const prevTripped = deadlineTripped;
    const armedHere = activeDeadline === 0;
    const isDetached = armedHere && activeCpuBudgets.size === 0;
    const drainStart = performance.now();
    let trippedDuringDrain = false;
    let executedAnyJob = false;
    if (armedHere) {
      let drainBudgetMs: number;
      if (isDetached) {
        drainBudgetMs = getRemainingDetachedCpuMs(drainStart);
      } else {
        let minActiveRemaining = Infinity;
        for (const budget of activeCpuBudgets) {
          minActiveRemaining = Math.min(minActiveRemaining, budget.getRemainingMs());
        }
        drainBudgetMs = Math.min(minActiveRemaining, getRemainingWindowCpuMs(drainStart));
      }
      if (drainBudgetMs <= 0) {
        trippedDuringDrain = true;
      } else {
        deadlineTripped = false;
        activeDeadline = drainStart + drainBudgetMs;
      }
    }
    try {
      if (!trippedDuringDrain) {
        while (true) {
          if (isInterrupted()) {
            trippedDuringDrain = true;
            break;
          }
          const res = runtime.executePendingJobs(32);
          if (res.error) {
            executedAnyJob = true;
            if (isInterrupted()) trippedDuringDrain = true;
            res.error.dispose();
            break;
          }
          if (res.value === 0) break;
          executedAnyJob = true;
        }
      }
    } finally {
      const endNow = performance.now();
      const rawBurnedMs = Math.max(0, endNow - drainStart);
      const burnedMs = armedHere ? Math.max(executedAnyJob ? 0.05 : 0, rawBurnedMs) : 0;
      if (prevDeadline > 0 && prevTripped) {
        deadlineTripped = true;
      }
      activeDeadline = prevDeadline;
      if (armedHere) {
        recordCpuBurn(endNow, burnedMs, isDetached);
        if (activeCpuBudgets.size > 0) {
          for (const budget of [...activeCpuBudgets]) {
            try { budget.onBurn(burnedMs, trippedDuringDrain); } catch { /* ignore */ }
          }
        }
        if (isDetached) {
          if (trippedDuringDrain || getRemainingDetachedCpuMs(endNow) <= 0 || getRemainingWindowCpuMs(endNow) <= 0) {
            quarantineOnCpuExhaustion(
              `Plugin "${options.pluginId}" exceeded detached CPU execution budget (${timeoutMs}ms)`,
            );
          }
        } else if (trippedDuringDrain || getRemainingWindowCpuMs(endNow) <= 0) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }
  };

  /**
   * Arm the QuickJS interrupt deadline and CPU accounting around ANY async settlement step
   * (`toQuickJsValue`, `ctx.newError`/`stampRefusal`, `deferred.resolve`/`reject`, and `drainJobs`)
   * so guest prototype setters/getters/thenables can NEVER spin with an unarmed interrupt handler.
   */
  const runSettledVmStep = (step: () => void): void => {
    if (disposed || cpuQuarantined) return;
    const prevDeadline = activeDeadline;
    const prevTripped = deadlineTripped;
    const armedHere = activeDeadline === 0;
    const isDetached = armedHere && activeCpuBudgets.size === 0;
    const stepStart = performance.now();
    let tripped = false;
    if (armedHere) {
      let budgetMs: number;
      if (isDetached) {
        budgetMs = getRemainingDetachedCpuMs(stepStart);
      } else {
        let minActiveRemaining = Infinity;
        for (const budget of activeCpuBudgets) {
          minActiveRemaining = Math.min(minActiveRemaining, budget.getRemainingMs());
        }
        budgetMs = Math.min(minActiveRemaining, getRemainingWindowCpuMs(stepStart));
      }
      if (budgetMs <= 0) {
        tripped = true;
      } else {
        deadlineTripped = false;
        activeDeadline = stepStart + budgetMs;
      }
    }
    try {
      if (!tripped) {
        step();
        if (isInterrupted()) {
          tripped = true;
        } else {
          drainJobs();
          if (isInterrupted()) {
            tripped = true;
          }
        }
      }
    } catch {
      if (isInterrupted()) {
        tripped = true;
      }
    } finally {
      const endNow = performance.now();
      const burnedMs = armedHere ? Math.max(0.05, Math.max(0, endNow - stepStart)) : 0;
      if (prevDeadline > 0 && prevTripped) {
        deadlineTripped = true;
      }
      activeDeadline = prevDeadline;
      if (armedHere) {
        recordCpuBurn(endNow, burnedMs, isDetached);
        if (activeCpuBudgets.size > 0) {
          for (const budget of [...activeCpuBudgets]) {
            try { budget.onBurn(burnedMs, tripped); } catch { /* ignore */ }
          }
        }
        if (isDetached) {
          if (tripped || getRemainingDetachedCpuMs(endNow) <= 0 || getRemainingWindowCpuMs(endNow) <= 0) {
            quarantineOnCpuExhaustion(
              `Plugin "${options.pluginId}" exceeded detached CPU execution budget (${timeoutMs}ms)`,
            );
          }
        } else if (tripped || getRemainingWindowCpuMs(endNow) <= 0) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }
  };

  const attachIntrinsicPromiseResolution = (
    promiseHandle: QuickJSHandle,
    isCancelled: () => boolean,
  ): Promise<import('quickjs-emscripten-core').VmCallResult<QuickJSHandle>> => {
    if (!intrinsicPromiseThenHandle || !intrinsicPromiseThenHandle.alive) {
      throw new Error(`Plugin "${options.pluginId}" intrinsic Promise.prototype.then handle is unavailable`);
    }
    return new Promise((resolvePromise) => {
      let settled = false;
      let onFulfilled: QuickJSHandle | undefined;
      let onRejected: QuickJSHandle | undefined;
      try {
        onFulfilled = assertQuickJsAllocated(
          ctx,
          ctx.newFunction('__gv_on_fulfilled', (resHandle) => {
            if (settled || disposed || isCancelled()) {
              settled = true;
              return ctx.undefined;
            }
            settled = true;
            const safeVal = resHandle && resHandle.alive && resHandle !== ctx.undefined ? retain(resHandle) : ctx.undefined;
            resolvePromise({ value: safeVal });
            return ctx.undefined;
          }),
        );
        onRejected = assertQuickJsAllocated(
          ctx,
          ctx.newFunction('__gv_on_rejected', (errHandle) => {
            if (settled || disposed || isCancelled()) {
              settled = true;
              return ctx.undefined;
            }
            settled = true;
            const safeErr = errHandle && errHandle.alive && errHandle !== ctx.undefined ? retain(errHandle) : ctx.undefined;
            resolvePromise({ error: safeErr });
            return ctx.undefined;
          }),
        );
        const attachRes = ctx.callFunction(intrinsicPromiseThenHandle, promiseHandle, onFulfilled, onRejected);
        if (attachRes.error) {
          settled = true;
          if (attachRes.error !== ctx.undefined && attachRes.error.alive) {
            retainedHandles.add(attachRes.error);
          }
          resolvePromise({ error: attachRes.error });
        } else {
          attachRes.value.dispose();
        }
      } finally {
        if (onFulfilled?.alive) onFulfilled.dispose();
        if (onRejected?.alive) onRejected.dispose();
      }
    });
  };

  const unwrapVmHandle = async (
    valHandle: QuickJSHandle,
    deadline = performance.now() + timeoutMs,
  ): Promise<unknown> => {
    let pendingResolution: Promise<import('quickjs-emscripten-core').VmCallResult<QuickJSHandle>> | undefined;
    let settledOrRejected = false;
    const prevDeadline = activeDeadline;
    if (prevDeadline === 0) {
      deadlineTripped = false;
    }
    const syncStart = performance.now();
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, deadline) : deadline;
    let syncTimedOut = false;
    try {
      if (isInterrupted()) {
        syncTimedOut = true;
        throw new Error(
          hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`,
        );
      }
      drainJobs();
      if (isInterrupted()) {
        syncTimedOut = true;
        throw new Error(
          hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`,
        );
      }
      const promiseState = ctx.getPromiseState(valHandle);
      if (promiseState.type === 'fulfilled') {
        try {
          return dumpVm(promiseState.value);
        } finally {
          promiseState.value.dispose();
        }
      }
      if (promiseState.type === 'rejected') {
        let errMsg = 'Plugin promise rejected';
        try {
          const dumped = dumpVm(promiseState.error);
          errMsg =
            dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
              ? ((dumped as Record<string, unknown>)['message'] as string)
              : String(dumped);
        } finally {
          promiseState.error.dispose();
        }
        throw rethrowIfStamped(new Error(errMsg));
      }
      if (promiseState.type === 'pending') {
        if (pendingDeferreds.size === 0) {
          throw new Error(`Plugin "${options.pluginId}" returned an unsettled Promise with no pending host operation`);
        }
        pendingResolution = attachIntrinsicPromiseResolution(valHandle, () => settledOrRejected || disposed);
      } else {
        return dumpVm(valHandle);
      }
    } catch (err) {
      if (isInterrupted()) syncTimedOut = true;
      throw err;
    } finally {
      if (isInterrupted()) syncTimedOut = true;
      // Dispose `valHandle` and restore deadline synchronously BEFORE any await so `dispose()` never sees a leaked handle
      if (!disposed) {
        try { valHandle.dispose(); } catch { /* already disposed */ }
      }
      activeDeadline = prevDeadline;
      if (prevDeadline === 0) {
        const syncEnd = performance.now();
        recordCpuBurn(syncEnd, Math.max(0, syncEnd - syncStart), false);
        if (hostOom) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" exceeded memory limit`);
        } else if (syncTimedOut && (pendingDeferreds.size > 0 || runtime.hasPendingJob() || getRemainingWindowCpuMs(syncEnd) <= 0)) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }

    type WaitBucket = 'ui' | 'host_io' | 'cpu';
    const waitStartNow = performance.now();
    let remainingCpuMs = Math.max(
      0,
      Math.min(timeoutMs, deadline - waitStartNow, getRemainingWindowCpuMs(waitStartNow)),
    );
    if (remainingCpuMs <= 0) {
      const err = new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
      quarantineOnCpuExhaustion(err.message);
      throw err;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onDisposeReject: ((err: Error) => void) | undefined;
    let onWaitStateChanged: (() => void) | undefined;
    let cpuBudgetEntry: ActiveCpuBudget | undefined;
    try {
      return await Promise.race([
        pendingResolution.then((settled) => {
          const disposeSettledHandle = (): void => {
            if (disposed) return;
            if (settled.error) {
              if (retainedHandles.has(settled.error)) {
                release(settled.error);
              } else if (settled.error !== ctx.undefined && settled.error.alive) {
                try { settled.error.dispose(); } catch { /* ignore */ }
              }
            } else if (settled.value) {
              if (retainedHandles.has(settled.value)) {
                release(settled.value);
              } else if (settled.value !== ctx.undefined && settled.value.alive) {
                try { settled.value.dispose(); } catch { /* ignore */ }
              }
            }
          };
          if (settledOrRejected || disposed || cpuQuarantined) {
            disposeSettledHandle();
            throw new Error(cpuQuarantineReason ?? `Plugin "${options.pluginId}" disposed while promise was pending`);
          }
          settledOrRejected = true;
          const prevAsyncDeadline = activeDeadline;
          if (prevAsyncDeadline === 0) {
            deadlineTripped = false;
          }
          const resumeStart = performance.now();
          const resumeBudget = Math.min(remainingCpuMs, getRemainingWindowCpuMs(resumeStart));
          if (resumeBudget <= 0) {
            disposeSettledHandle();
            const err = new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
            if (prevAsyncDeadline === 0) quarantineOnCpuExhaustion(err.message);
            throw err;
          }
          // Resume JS execution with the remaining JS CPU budget (idle host UI/IO waits do NOT consume JS CPU deadline)
          const resumeDeadline = resumeStart + resumeBudget;
          activeDeadline = prevAsyncDeadline > 0 ? Math.min(prevAsyncDeadline, resumeDeadline) : resumeDeadline;
          let resumeTimedOut = false;
          try {
            if (isInterrupted()) {
              resumeTimedOut = true;
              disposeSettledHandle();
              throw new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
            }
            if (settled.error) {
              let errMsg = 'Plugin promise rejected';
              try {
                const dumped = dumpVm(settled.error);
                errMsg =
                  dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
                    ? ((dumped as Record<string, unknown>)['message'] as string)
                    : typeof dumped === 'string'
                      ? dumped
                      : (JSON.stringify(dumped) ?? String(dumped));
              } finally {
                disposeSettledHandle();
              }
              throw rethrowIfStamped(new Error(errMsg));
            }
            try {
              return settled.value ? dumpVm(settled.value) : undefined;
            } finally {
              disposeSettledHandle();
            }
          } catch (err) {
            if (isInterrupted()) resumeTimedOut = true;
            throw err;
          } finally {
            if (isInterrupted()) resumeTimedOut = true;
            activeDeadline = prevAsyncDeadline;
            if (prevAsyncDeadline === 0) {
              const resumeEnd = performance.now();
              recordCpuBurn(resumeEnd, Math.max(0, resumeEnd - resumeStart), false);
              if (resumeTimedOut || getRemainingWindowCpuMs(resumeEnd) <= 0) {
                quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
              }
            }
          }
        }),
        new Promise<never>((_, reject) => {
          const failWait = (err: Error): void => {
            if (settledOrRejected) return;
            settledOrRejected = true;
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
            }
            reject(err);
          };
          onDisposeReject = failWait;
          disposeRejectors.add(failWait);

          const currentBucket = (): WaitBucket =>
            activeUiPromptWaits > 0 ? 'ui' : activeHostIoWaits > 0 ? 'host_io' : 'cpu';

          let activeBucket: WaitBucket = currentBucket();
          let bucketStartMs = performance.now();
          let uiWaitElapsedMs = 0;
          let hostIoWaitElapsedMs = 0;
          let cpuIdleElapsedMs = 0;

          const flushBucketElapsed = (now: number): void => {
            const delta = Math.max(0, now - bucketStartMs);
            bucketStartMs = now;
            if (activeBucket === 'ui') uiWaitElapsedMs += delta;
            else if (activeBucket === 'host_io') hostIoWaitElapsedMs += delta;
            else cpuIdleElapsedMs += delta;
          };

          const rescheduleTimer = (): void => {
            if (settledOrRejected) return;
            if (timer) {
              clearTimeout(timer);
              timer = undefined;
            }
            const now = performance.now();
            flushBucketElapsed(now);
            activeBucket = currentBucket();

            let waitMs: number;
            let timeoutError: string;
            if (activeBucket === 'ui') {
              waitMs = maxUiPromptWaitMs - uiWaitElapsedMs;
              timeoutError = `Plugin "${options.pluginId}" UI prompt wait timed out after ${maxUiPromptWaitMs}ms`;
            } else if (activeBucket === 'host_io') {
              waitMs = maxHostIoWaitMs - hostIoWaitElapsedMs;
              timeoutError = `Plugin "${options.pluginId}" host I/O wait timed out after ${maxHostIoWaitMs}ms`;
            } else {
              waitMs = remainingCpuMs - cpuIdleElapsedMs;
              timeoutError = `Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`;
            }
            if (waitMs <= 0) {
              const err = new Error(timeoutError);
              failWait(err);
              if (activeBucket === 'cpu') {
                quarantineOnCpuExhaustion(timeoutError);
              } else if (activeCpuBudgets.size <= 1) {
                cancelPendingDeferreds();
              }
              return;
            }
            timer = setTimeout(() => {
              rescheduleTimer();
            }, Math.max(1, Math.ceil(waitMs)));
            (timer as unknown as { unref?: () => void }).unref?.();
          };

          onWaitStateChanged = rescheduleTimer;
          waitStateListeners.add(rescheduleTimer);

          cpuBudgetEntry = {
            getRemainingMs: () => Math.max(0, remainingCpuMs - cpuIdleElapsedMs),
            onBurn: (burnedMs, tripped) => {
              if (settledOrRejected) return;
              remainingCpuMs = Math.max(0, remainingCpuMs - burnedMs);
              if (tripped || remainingCpuMs <= 0) {
                const err = new Error(`Plugin "${options.pluginId}" callback timed out after ${timeoutMs}ms`);
                failWait(err);
                quarantineOnCpuExhaustion(err.message);
                return;
              }
              rescheduleTimer();
            },
          };
          activeCpuBudgets.add(cpuBudgetEntry);

          rescheduleTimer();
        }),
      ]);
    } finally {
      settledOrRejected = true;
      if (timer) clearTimeout(timer);
      if (onDisposeReject) disposeRejectors.delete(onDisposeReject);
      if (onWaitStateChanged) waitStateListeners.delete(onWaitStateChanged);
      if (cpuBudgetEntry) activeCpuBudgets.delete(cpuBudgetEntry);
    }
  };

  const isNonNullObject = (h: QuickJSHandle | undefined): h is QuickJSHandle =>
    Boolean(h) && ctx.typeof(h!) === 'object' && !ctx.sameValue(h!, ctx.null);

  const readTrimmedString = (h: QuickJSHandle | undefined): string => {
    if (!h) return '';
    const v = dumpVm(h);
    return typeof v === 'string' ? v.trim() : '';
  };

  const callVmFunction = async (fnHandle: QuickJSHandle, args: readonly unknown[]): Promise<unknown> => {
    if (disposed || cpuQuarantined || hostOom) {
      throw new Error(cpuQuarantineReason ?? (hostOom ? `Plugin "${options.pluginId}" exceeded memory limit` : `Plugin "${options.pluginId}" is disposed`));
    }
    const prevDeadline = activeDeadline;
    const callStart = performance.now();
    let budgetMs = timeoutMs;
    if (prevDeadline === 0) {
      const windowRemaining = getRemainingWindowCpuMs(callStart);
      if (windowRemaining <= 0) {
        const msg = `Plugin "${options.pluginId}" exceeded cumulative CPU execution budget (${pluginWindowCpuBudgetMs}ms)`;
        quarantineOnCpuExhaustion(msg);
        throw new Error(msg);
      }
      budgetMs = Math.min(timeoutMs, windowRemaining);
      deadlineTripped = false;
    }
    const deadline = callStart + budgetMs;
    activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, deadline) : deadline;
    const argHandles: QuickJSHandle[] = [];
    let valHandle: QuickJSHandle;
    let timedOutSync = false;
    try {
      for (const a of args) {
        argHandles.push(toQuickJsValue(ctx, a));
      }
      const res = ctx.callFunction(fnHandle, ctx.undefined, ...argHandles);
      if (res.error) {
        const trippedBeforeDump = isInterrupted();
        if (trippedBeforeDump) timedOutSync = true;
        let dumped: unknown;
        try {
          dumped = hostOom
            ? `Plugin "${options.pluginId}" exceeded memory limit`
            : trippedBeforeDump
              ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
              : dumpVm(res.error);
        } finally {
          res.error.dispose();
        }
        const errMsg =
          dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
            ? ((dumped as Record<string, unknown>)['message'] as string)
            : String(dumped);
        throw rethrowIfStamped(new Error(errMsg));
      }
      valHandle = res.value;
    } finally {
      // Dispose argument handles synchronously before any `await` and ALWAYS restore activeDeadline
      for (const h of argHandles) {
        try { h.dispose(); } catch { /* ignore */ }
      }
      activeDeadline = prevDeadline;
      if (prevDeadline === 0) {
        const callEnd = performance.now();
        recordCpuBurn(callEnd, Math.max(0, callEnd - callStart), false);
        if (hostOom) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" exceeded memory limit`);
        } else if (timedOutSync && (pendingDeferreds.size > 0 || runtime.hasPendingJob() || getRemainingWindowCpuMs(callEnd) <= 0)) {
          quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
        }
      }
    }
    return unwrapVmHandle(valHandle, deadline);
  };

  const commands: BridgedPluginCommand[] = [];
  const tools: BridgedPluginTool[] = [];
  const providers: BridgedPluginProvider[] = [];
  const virtualModels: BridgedPluginVirtualModel[] = [];
  const gatewayMethods: BridgedPluginGatewayMethod[] = [];
  const channels: BridgedPluginChannel[] = [];
  const hooks: BridgedPluginHook[] = [];
  const panels: BridgedPluginPanel[] = [];
  const eventListeners = new Map<string, Set<QuickJSHandle>>();
  const localEventDepthStore = new AsyncLocalStorage<number>();
  let localPendingEvents = 0;
  let localEventWindowStartMs = 0;
  let localEventWindowCount = 0;
  let uiPromptWindowStartMs = 0;
  let uiPromptWindowCount = 0;
  let hostCallWindowStartMs = 0;
  let hostCallWindowCount = 0;

  const dispatchLocalEvent = async (eventName: string, payload: unknown, inheritedDepth?: number): Promise<void> => {
    if (disposed) return;
    const exact = eventListeners.get(eventName);
    const wildcard = eventName !== '*' ? eventListeners.get('*') : undefined;
    const listeners: QuickJSHandle[] = [];
    if (exact) listeners.push(...exact);
    if (wildcard) listeners.push(...wildcard);
    if (listeners.length === 0) return;
    const currentDepth = localEventDepthStore.getStore() ?? 0;
    const nextDepth = inheritedDepth !== undefined
      ? Math.max(currentDepth + 1, inheritedDepth)
      : currentDepth + 1;
    if (nextDepth > MAX_SANDBOX_EVENT_DEPTH) {
      throw new Error(`Plugin "${options.pluginId}" event dispatch depth limit (${MAX_SANDBOX_EVENT_DEPTH}) exceeded`);
    }
    await localEventDepthStore.run(nextDepth, async () => {
      for (const listener of listeners) {
        if (disposed || !listener.alive) continue;
        const stillSubscribed =
          eventListeners.get(eventName)?.has(listener) === true
          || (eventName !== '*' && eventListeners.get('*')?.has(listener) === true);
        if (!stillSubscribed) continue;
        await callVmFunction(listener, [payload]);
      }
    });
  };

  const returnStampedRefusal = (err: PluginTierRefusalError): QuickJSHandle | { error: QuickJSHandle } => {
    const eh = stampRefusal(err);
    return eh ? { error: eh } : ctx.undefined;
  };

  const requireCap = (
    cap: PluginCapability,
    requiredTier: PluginTrustTier = 'limited',
  ): QuickJSHandle | { error: QuickJSHandle } | undefined => {
    if (!grantedSet.has(cap)) {
      return returnStampedRefusal(
        new PluginTierRefusalError(
          `Plugin "${options.pluginId}" lacks capability "${cap}" (tier: ${options.trustTier}).`,
          cap,
          requiredTier,
        ),
      );
    }
    return undefined;
  };

  // Build bridged PluginAPI object inside the VM
  const apiObj = ctx.newObject();

  const attachFn = (
    target: QuickJSHandle,
    name: string,
    impl: (...fnArgs: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle } | void,
  ): void => {
    const fn = ctx.newFunction(name, (...fnArgs) => {
      try {
        const res = impl(...fnArgs);
        if (res && typeof res === 'object' && 'error' in res) {
          return res;
        }
        return res ?? ctx.undefined;
      } catch (err) {
        if (hostOom || disposed) return ctx.undefined;
        if (err instanceof PluginTierRefusalError) {
          return returnStampedRefusal(err);
        }
        return returnSafeError(err instanceof Error ? err.message : String(err));
      }
    });
    try {
      ctx.setProp(target, name, fn);
    } finally {
      fn.dispose();
    }
  };

  attachFn(apiObj, 'log', (levelH, msgH) => {
    const level = levelH ? String(dumpVm(levelH)) : 'info';
    const msg = msgH ? String(dumpVm(msgH)) : '';
    options.host?.log?.(level, msg);
  });

  attachFn(apiObj, 'getConfig', (keyH) => {
    const key = keyH ? String(dumpVm(keyH)) : '';
    const val = options.host?.getConfig?.(key);
    return toQuickJsValueNoThrow(val);
  });

  attachFn(apiObj, 'registerCommand', (nameH, descH, handlerH) => {
    const refused = requireCap('register.command', 'limited');
    if (refused) return refused;
    if (commands.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum command registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const rawName = nameH ? dumpVm(nameH) : undefined;
    const name = typeof rawName === 'string' ? normalizePluginCommandName(rawName) : null;
    const rawDesc = descH ? dumpVm(descH) : '';
    const description = typeof rawDesc === 'string' ? rawDesc.slice(0, MAX_SANDBOX_DESCRIPTION_CHARS) : '';
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return returnSafeError(
        !handlerH || ctx.typeof(handlerH) !== 'function'
          ? 'registerCommand requires (name, description, handler)'
          : `registerCommand name "${String(rawName ?? '').slice(0, 64)}" is invalid: must match optional "/" followed by ${PLUGIN_COMMAND_NAME_RE.source}`,
      );
    }
    const retained = retain(handlerH);
    let unregistered = false;
    let registeredOnHost = false;
    const cmd: BridgedPluginCommand = {
      name,
      description,
      execute: async (args, print, cmdCtx) => {
        if (disposed || cpuQuarantined || hostOom) {
          throw new Error(cpuQuarantineReason ?? (hostOom ? `Plugin "${options.pluginId}" exceeded memory limit` : `Plugin "${options.pluginId}" is disposed`));
        }
        if (unregistered) throw new Error(`Command "${name}" has been unregistered`);
        const prevDeadline = activeDeadline;
        const callStart = performance.now();
        let budgetMs = timeoutMs;
        if (prevDeadline === 0) {
          const windowRemaining = getRemainingWindowCpuMs(callStart);
          if (windowRemaining <= 0) {
            const msg = `Plugin "${options.pluginId}" exceeded cumulative CPU execution budget (${pluginWindowCpuBudgetMs}ms)`;
            quarantineOnCpuExhaustion(msg);
            throw new Error(msg);
          }
          budgetMs = Math.min(timeoutMs, windowRemaining);
          deadlineTripped = false;
        }
        const nextDeadline = callStart + budgetMs;
        activeDeadline = prevDeadline > 0 ? Math.min(prevDeadline, nextDeadline) : nextDeadline;
        const argHandles: QuickJSHandle[] = [];
        let valHandle: QuickJSHandle;
        let timedOutSync = false;
        try {
          const argsHandle = assertQuickJsAllocated(ctx, ctx.newString(args));
          argHandles.push(argsHandle);
          const ctxArg = assertQuickJsAllocated(ctx, ctx.newObject());
          argHandles.push(ctxArg);
          if (cmdCtx) {
            for (const [k, v] of Object.entries(cmdCtx)) {
              if (k === 'print' || FORBIDDEN_DUMP_KEYS.has(k)) continue;
              const propH = toQuickJsValue(ctx, v);
              try {
                ctx.defineProp(ctxArg, k, { value: propH, enumerable: true, configurable: true });
              } finally {
                propH.dispose();
              }
            }
          }
          // Expose a safe print callback inside a lightweight object via VM wrapper
          const printFn = assertQuickJsAllocated(
            ctx,
            ctx.newFunction('print', (lineH) => {
              print(lineH ? String(dumpVm(lineH)) : '');
            }),
          );
          try {
            ctx.defineProp(ctxArg, 'print', { value: printFn, enumerable: true, configurable: true });
          } finally {
            printFn.dispose();
          }
          const res = ctx.callFunction(retained, ctx.undefined, argsHandle, ctxArg);
          if (res.error) {
            const trippedBeforeDump = isInterrupted();
            if (trippedBeforeDump) timedOutSync = true;
            let dumped: unknown;
            try {
              dumped = hostOom
                ? `Plugin "${options.pluginId}" exceeded memory limit`
                : trippedBeforeDump
                  ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
                  : dumpVm(res.error);
            } finally {
              res.error.dispose();
            }
            const msg =
              dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
                ? ((dumped as Record<string, unknown>)['message'] as string)
                : String(dumped);
            throw rethrowIfStamped(new Error(msg));
          }
          valHandle = res.value;
        } finally {
          for (const h of argHandles) {
            try { h.dispose(); } catch { /* ignore */ }
          }
          activeDeadline = prevDeadline;
          if (prevDeadline === 0) {
            const callEnd = performance.now();
            recordCpuBurn(callEnd, Math.max(0, callEnd - callStart), false);
            if (hostOom) {
              quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" exceeded memory limit`);
            } else if (timedOutSync && (pendingDeferreds.size > 0 || runtime.hasPendingJob() || getRemainingWindowCpuMs(callEnd) <= 0)) {
              quarantineOnCpuExhaustion(`Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`);
            }
          }
        }
        return unwrapVmHandle(valHandle, nextDeadline);
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        release(retained);
        const idx = commands.indexOf(cmd);
        if (idx >= 0) commands.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onCommandUnregistered?.(cmd);
        }
      },
    };
    commands.push(cmd);
    try {
      options.host?.onCommandRegistered?.(cmd);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        cmd.unregister();
      });
    } catch (err) {
      cmd.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerTool', (nameH, schemaH, handlerH, optsH) => {
    const refused = requireCap('register.tool', 'limited');
    if (refused) return refused;
    if (tools.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum tool registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const name = readTrimmedString(nameH);
    const rawSchema = isNonNullObject(schemaH) ? dumpVm(schemaH) : undefined;
    const schema = rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
      ? (rawSchema as Record<string, unknown>)
      : {};
    const rawOpts = isNonNullObject(optsH) ? dumpVm(optsH) : undefined;
    const toolOpts = rawOpts && typeof rawOpts === 'object' && !Array.isArray(rawOpts)
      ? (rawOpts as Record<string, unknown>)
      : undefined;
    if (!name || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return returnSafeError('registerTool requires (name, schema, handler)');
    }
    if (!PLUGIN_TOOL_NAME_RE.test(name)) {
      return returnSafeError(`registerTool name "${name.slice(0, 64)}" must match ${PLUGIN_TOOL_NAME_RE.source}`);
    }
    let meta: { readonly riskClass: RiskClass; readonly description: string; readonly inputSchema: JsonSchemaObject };
    try {
      meta = extractPluginToolMetadata(schema, toolOpts);
    } catch (err) {
      return returnSafeError(err instanceof Error ? err.message : String(err));
    }
    const retained = retain(handlerH);
    let unregistered = false;
    let registeredOnHost = false;
    const tool: BridgedPluginTool = {
      name,
      description: meta.description.slice(0, MAX_SANDBOX_DESCRIPTION_CHARS),
      riskClass: meta.riskClass,
      schema,
      inputSchema: meta.inputSchema,
      execute: (args) => {
        if (unregistered) {
          return Promise.reject(new Error(`Tool "${name}" has been unregistered`));
        }
        return callVmFunction(retained, [args]);
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        release(retained);
        const idx = tools.indexOf(tool);
        if (idx >= 0) tools.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onToolUnregistered?.(tool);
        }
      },
    };
    tools.push(tool);
    try {
      options.host?.onToolRegistered?.(tool);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        tool.unregister();
      });
    } catch (err) {
      tool.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerProvider', (nameH, cfgH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return refused;
    if (providers.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum provider registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const name = readTrimmedString(nameH);
    if (!name || !isNonNullObject(cfgH)) {
      return returnSafeError('registerProvider requires a name and configuration object');
    }
    const rawCfg = dumpVm(cfgH);
    const cfg = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg)
      ? (rawCfg as Record<string, unknown>)
      : undefined;
    const baseURL = typeof cfg?.['baseURL'] === 'string' ? cfg['baseURL'] : '';
    const models = cfg?.['models'];
    let validUrl = false;
    try {
      const safe = assertSafeServiceBaseUrl(baseURL, `plugin "${options.pluginId}" provider baseURL`);
      const u = new URL(safe);
      validUrl = (u.protocol === 'http:' || u.protocol === 'https:') && !isCloudMetadataHost(u.hostname);
    } catch {
      validUrl = false;
    }
    if (!cfg || !validUrl || !Array.isArray(models) || models.length === 0) {
      return returnSafeError('registerProvider requires a safe http/https baseURL and non-empty models array');
    }
    const providerValidationErr = validatePluginProviderRegistration(options.pluginId, options.trustTier, name, cfg);
    if (providerValidationErr) {
      return returnSafeError(providerValidationErr);
    }
    let unregistered = false;
    let registeredOnHost = false;
    const provider: BridgedPluginProvider = {
      name,
      baseURL,
      models,
      config: cfg,
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        const idx = providers.indexOf(provider);
        if (idx >= 0) providers.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onProviderUnregistered?.(provider);
        }
      },
    };
    providers.push(provider);
    try {
      options.host?.onProviderRegistered?.(name, cfg, provider);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        provider.unregister();
      });
    } catch (err) {
      provider.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerVirtualModel', (specH) => {
    const refused = requireCap('register.provider', 'limited');
    if (refused) return refused;
    if (virtualModels.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum virtual model registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!isNonNullObject(specH)) {
      return returnSafeError('registerVirtualModel requires an options object');
    }
    let id: string;
    const idH = ctx.getProp(specH, 'id');
    try {
      id = readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let meta: Record<string, unknown>;
    let providerName: string | undefined;
    let retainedRoute: QuickJSHandle;
    const routeH = ctx.getProp(specH, 'route');
    try {
      if (!id || ctx.typeof(routeH) !== 'function') {
        return returnSafeError('registerVirtualModel requires id and route(ctx) function');
      }
      const rawMeta = dumpVm(specH);
      meta = rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : {};
      if (meta['providerName'] !== undefined) {
        if (typeof meta['providerName'] !== 'string') {
          return returnSafeError('registerVirtualModel providerName must be a string when provided');
        }
        providerName = meta['providerName'];
      }
      const vmValidationErr = validatePluginVirtualModelRegistration(id, providerName, options.trustTier);
      if (vmValidationErr) {
        return returnSafeError(vmValidationErr);
      }
      retainedRoute = retain(routeH);
    } finally {
      routeH.dispose();
    }
    let unregistered = false;
    let registeredOnHost = false;
    const virtualModel: BridgedPluginVirtualModel = {
      id,
      ...(typeof meta['displayName'] === 'string' ? { displayName: meta['displayName'] } : {}),
      ...(typeof meta['description'] === 'string' ? { description: meta['description'] } : {}),
      ...(providerName !== undefined ? { providerName } : {}),
      route: (routeCtx) => {
        if (unregistered) {
          return Promise.reject(new Error(`Virtual model "${id}" has been unregistered`));
        }
        return callVmFunction(retainedRoute, [routeCtx]);
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        release(retainedRoute);
        const idx = virtualModels.indexOf(virtualModel);
        if (idx >= 0) virtualModels.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onVirtualModelUnregistered?.(virtualModel);
        }
      },
    };
    virtualModels.push(virtualModel);
    try {
      options.host?.onVirtualModelRegistered?.(virtualModel);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        virtualModel.unregister();
      });
    } catch (err) {
      virtualModel.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerGatewayMethod', (descH, handlerH) => {
    const refused = requireCap('register.gateway', 'limited');
    if (refused) return refused;
    if (gatewayMethods.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum gateway method registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!isNonNullObject(descH) || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return returnSafeError('registerGatewayMethod requires (descriptor, handler)');
    }
    const raw = dumpVm(descH);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return returnSafeError('registerGatewayMethod requires a descriptor object');
    }
    const desc = raw as Record<string, unknown>;
    const rawId = typeof desc['id'] === 'string'
      ? desc['id'].trim()
      : typeof desc['method'] === 'string'
        ? desc['method'].trim()
        : '';
    if (isInvalidPluginSelectorIdentifier(rawId)) {
      return returnSafeError(
        `registerGatewayMethod descriptor.id must be a non-empty identifier (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
      );
    }
    let access: 'public' | 'authenticated' | 'operator' | 'internal' = 'authenticated';
    if (desc['access'] !== undefined) {
      if (typeof desc['access'] !== 'string' || !VALID_GATEWAY_ACCESS.has(desc['access'])) {
        return returnSafeError(`registerGatewayMethod descriptor.access "${String(desc['access']).slice(0, 64)}" is invalid`);
      }
      access = desc['access'] as 'public' | 'authenticated' | 'operator' | 'internal';
    }
    let transport: ('internal' | 'http' | 'ws' | 'ipc')[] = ['internal'];
    if (desc['transport'] !== undefined) {
      if (!Array.isArray(desc['transport'])) {
        return returnSafeError('registerGatewayMethod descriptor.transport must be an array');
      }
      const filtered: ('internal' | 'http' | 'ws' | 'ipc')[] = [];
      for (const item of desc['transport']) {
        if (typeof item !== 'string' || !VALID_GATEWAY_TRANSPORTS.has(item)) {
          return returnSafeError(`registerGatewayMethod descriptor.transport entry "${String(item).slice(0, 64)}" is invalid`);
        }
        filtered.push(item as 'internal' | 'http' | 'ws' | 'ipc');
      }
      if (filtered.length > 0) transport = filtered;
    }
    if (desc['method'] !== undefined && typeof desc['method'] !== 'string') {
      return returnSafeError('registerGatewayMethod descriptor.method must be a string when provided');
    }
    const methodName = typeof desc['method'] === 'string' && desc['method'].trim() ? desc['method'].trim() : rawId;
    if (isInvalidPluginSelectorIdentifier(methodName)) {
      return returnSafeError(
        `registerGatewayMethod descriptor.method must be a non-empty identifier (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
      );
    }
    const validatedDesc: Record<string, unknown> = {
      ...desc,
      id: rawId,
      method: methodName,
      access,
      transport,
    };
    const retained = retain(handlerH);
    let unregistered = false;
    let registeredOnHost = false;
    const invoke = (args: unknown): Promise<unknown> => {
      if (unregistered) {
        return Promise.reject(new Error(`Gateway method "${rawId}" has been unregistered`));
      }
      return callVmFunction(retained, [args]);
    };
    const gwMethod: BridgedPluginGatewayMethod = {
      id: rawId,
      method: methodName,
      access,
      transport,
      descriptor: validatedDesc,
      invoke,
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        release(retained);
        const idx = gatewayMethods.indexOf(gwMethod);
        if (idx >= 0) gatewayMethods.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onGatewayMethodUnregistered?.(gwMethod);
        }
      },
    };
    gatewayMethods.push(gwMethod);
    try {
      options.host?.onGatewayMethodRegistered?.(validatedDesc, invoke, gwMethod);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        gwMethod.unregister();
      });
    } catch (err) {
      gwMethod.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerChannelPlugin', (pluginH) => {
    const refused = requireCap('register.channel', 'limited');
    if (refused) return refused;
    if (channels.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum channel registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!isNonNullObject(pluginH)) {
      return returnSafeError('registerChannelPlugin requires a channel plugin object');
    }
    let id: string;
    const idH = ctx.getProp(pluginH, 'id');
    try {
      id = readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let surface: string;
    const surfaceH = ctx.getProp(pluginH, 'surface');
    try {
      surface = readTrimmedString(surfaceH);
    } finally {
      surfaceH.dispose();
    }
    let webhookPath: string;
    const pathH = ctx.getProp(pluginH, 'webhookPath');
    try {
      webhookPath = readTrimmedString(pathH);
    } finally {
      pathH.dispose();
    }
    let retained: QuickJSHandle;
    let retainedSend: QuickJSHandle | undefined;
    let handlerH: QuickJSHandle | undefined;
    let sendH: QuickJSHandle | undefined;
    try {
      handlerH = ctx.getProp(pluginH, 'handleWebhook');
      sendH = ctx.getProp(pluginH, 'send');
      if (isInvalidPluginSelectorIdentifier(id)) {
        return returnSafeError(
          `registerChannelPlugin requires a non-empty id (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
        );
      }
      if (isInvalidPluginSelectorIdentifier(surface)) {
        return returnSafeError(
          `registerChannelPlugin requires a non-empty surface (<= ${MAX_SANDBOX_SELECTOR_ID_CHARS} chars) without whitespace, ":", "/", or control characters`,
        );
      }
      const pathErr = validatePluginChannelWebhookPath(webhookPath);
      if (pathErr) {
        return returnSafeError(pathErr);
      }
      if (ctx.typeof(handlerH) !== 'function') {
        return returnSafeError('registerChannelPlugin requires a handleWebhook function');
      }
      retained = retain(handlerH);
      if (ctx.typeof(sendH) === 'function') {
        retainedSend = retain(sendH);
      }
    } finally {
      if (handlerH?.alive) handlerH.dispose();
      if (sendH?.alive) sendH.dispose();
    }
    let unregistered = false;
    let registeredOnHost = false;
    const channel: BridgedPluginChannel = {
      id,
      surface,
      webhookPath,
      handleWebhook: async (body, headers) => {
        if (unregistered) {
          throw new Error(`Channel plugin "${id}" has been unregistered`);
        }
        if (Buffer.byteLength(body, 'utf8') > MAX_CHANNEL_WEBHOOK_BODY_BYTES) {
          throw new Error(`Channel webhook body exceeded ${MAX_CHANNEL_WEBHOOK_BODY_BYTES} byte limit`);
        }
        return callVmFunction(retained, [body, headers]);
      },
      ...(retainedSend
        ? {
            send: async (message: unknown) => {
              if (unregistered) {
                throw new Error(`Channel plugin "${id}" has been unregistered`);
              }
              return callVmFunction(retainedSend, [message]);
            },
          }
        : {}),
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        release(retained);
        if (retainedSend) release(retainedSend);
        const idx = channels.indexOf(channel);
        if (idx >= 0) channels.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onChannelPluginUnregistered?.(channel);
        }
      },
    };
    channels.push(channel);
    try {
      options.host?.onChannelPluginRegistered?.(channel);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        channel.unregister();
      });
    } catch (err) {
      channel.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerHook', (patternH, defH) => {
    const refused = requireCap('register.hook', 'limited');
    if (refused) return refused;
    if (hooks.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum hook registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    const pattern = readTrimmedString(patternH);
    if (!pattern || !isNonNullObject(defH)) {
      return returnSafeError('registerHook requires (pattern, definition)');
    }
    let hookType: string;
    const typeH = ctx.getProp(defH, 'type');
    try {
      hookType = readTrimmedString(typeH);
    } finally {
      typeH.dispose();
    }
    if (hookType !== 'callback' && options.trustTier !== 'trusted') {
      const safeHookType = hookType.slice(0, 64);
      return returnStampedRefusal(
        new PluginTierRefusalError(
          `Hook type "${safeHookType}" is refused in "${options.trustTier}" tier; only callback hooks are allowed.`,
          `register.hook:${safeHookType}`,
          'trusted',
        ),
      );
    }

    let matchPredicate: Readonly<Record<string, unknown>> | undefined;
    const matchH = ctx.getProp(defH, 'match');
    try {
      if (isNonNullObject(matchH)) {
        const dumpedMatch = dumpVm(matchH);
        if (dumpedMatch && typeof dumpedMatch === 'object' && !Array.isArray(dumpedMatch)) {
          matchPredicate = dumpedMatch as Record<string, unknown>;
        }
      }
    } finally {
      matchH.dispose();
    }

    let hookAction: BridgedPluginHookAction | undefined;
    const actionH = ctx.getProp(defH, 'action');
    try {
      const rawAction = readTrimmedString(actionH);
      if (rawAction && VALID_HOOK_ACTIONS.has(rawAction)) {
        hookAction = rawAction as BridgedPluginHookAction;
      }
    } finally {
      actionH.dispose();
    }

    let hookMessage: string | undefined;
    const msgH = ctx.getProp(defH, 'message');
    try {
      const rawMsg = readTrimmedString(msgH);
      if (rawMsg) hookMessage = rawMsg;
    } finally {
      msgH.dispose();
    }

    let retained: QuickJSHandle | undefined;
    let commandStr: string | undefined;
    let promptStr: string | undefined;
    let hookTimeoutMs: number | undefined;

    if (hookType === 'callback') {
      const cbH = ctx.getProp(defH, 'callback');
      try {
        if (ctx.typeof(cbH) !== 'function') {
          return returnSafeError('Callback hook requires a callback function');
        }
        retained = retain(cbH);
      } finally {
        cbH.dispose();
      }
    } else if (hookType === 'command') {
      const shellRefused = requireCap('shell.exec', 'trusted');
      if (shellRefused) return shellRefused;
      const cmdH = ctx.getProp(defH, 'command');
      try {
        commandStr = readTrimmedString(cmdH);
      } finally {
        cmdH.dispose();
      }
      if (!commandStr) {
        return returnSafeError('Command hook requires a non-empty command string');
      }
      const timeoutH = ctx.getProp(defH, 'timeoutMs');
      try {
        const rawTimeout = dumpVm(timeoutH);
        if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0) {
          hookTimeoutMs = Math.max(500, Math.min(30_000, Math.floor(rawTimeout)));
        }
      } finally {
        timeoutH.dispose();
      }
    } else if (hookType === 'prompt') {
      const promptH = ctx.getProp(defH, 'prompt');
      try {
        promptStr = readTrimmedString(promptH);
      } finally {
        promptH.dispose();
      }
      if (!promptStr) {
        return returnSafeError('Prompt hook requires a non-empty prompt string');
      }
    } else {
      return returnSafeError(`Unsupported hook type "${hookType.slice(0, 64)}"; expected "callback", "command", or "prompt".`);
    }

    const normalizedHookType = hookType as BridgedPluginHookType;
    let unregistered = false;
    let registeredOnHost = false;
    const hook: BridgedPluginHook = {
      pattern,
      type: normalizedHookType,
      ...(commandStr !== undefined ? { command: commandStr } : {}),
      ...(promptStr !== undefined ? { prompt: promptStr } : {}),
      ...(matchPredicate !== undefined ? { match: matchPredicate } : {}),
      ...(hookTimeoutMs !== undefined ? { timeoutMs: hookTimeoutMs } : {}),
      ...(hookAction !== undefined ? { action: hookAction } : {}),
      ...(hookMessage !== undefined ? { message: hookMessage } : {}),
      invoke: (payload) => {
        if (unregistered) {
          return Promise.reject(new Error(`Hook "${pattern}" has been unregistered`));
        }
        if (retained) {
          return callVmFunction(retained, [payload]);
        }
        if (normalizedHookType === 'prompt') {
          return Promise.resolve({
            type: 'prompt',
            prompt: promptStr,
            ...(promptStr !== undefined ? { additionalContext: promptStr } : {}),
            ...(hookAction !== undefined ? { action: hookAction } : {}),
          });
        }
        return Promise.resolve({
          type: 'command',
          command: commandStr,
        });
      },
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        if (retained) release(retained);
        const idx = hooks.indexOf(hook);
        if (idx >= 0) hooks.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onHookUnregistered?.(hook);
        }
      },
    };
    hooks.push(hook);
    try {
      options.host?.onHookRegistered?.(hook);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        hook.unregister();
      });
    } catch (err) {
      hook.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'registerPanel', (specH) => {
    const refused = requireCap('register.panel', 'untrusted');
    if (refused) return refused;
    if (panels.length >= MAX_SANDBOX_REGISTRATIONS_PER_SURFACE) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum panel registrations (${MAX_SANDBOX_REGISTRATIONS_PER_SURFACE})`);
    }
    if (!isNonNullObject(specH)) {
      return returnSafeError('registerPanel requires { id, title, render }');
    }
    let id: string;
    const idH = ctx.getProp(specH, 'id');
    try {
      id = readTrimmedString(idH);
    } finally {
      idH.dispose();
    }
    let title: string;
    const titleH = ctx.getProp(specH, 'title');
    try {
      title = readTrimmedString(titleH);
    } finally {
      titleH.dispose();
    }
    let retained: QuickJSHandle;
    let retainedOnAction: QuickJSHandle | undefined;
    let renderH: QuickJSHandle | undefined;
    let onActionH: QuickJSHandle | undefined;
    try {
      renderH = ctx.getProp(specH, 'render');
      onActionH = ctx.getProp(specH, 'onAction');
      if (!id || !title || ctx.typeof(renderH) !== 'function') {
        return returnSafeError('registerPanel requires id, title, and render(w, h) function');
      }
      if (id.length > MAX_SANDBOX_PANEL_ID_CHARS) {
        return returnSafeError(`registerPanel id exceeds maximum length (${MAX_SANDBOX_PANEL_ID_CHARS} chars)`);
      }
      if (isInvalidPluginSelectorIdentifier(id)) {
        return returnSafeError('registerPanel id must not contain whitespace, ":", "/", or control characters');
      }
      title = title.slice(0, MAX_SANDBOX_PANEL_TITLE_CHARS);
      const onActionKind = ctx.typeof(onActionH);
      if (onActionKind !== 'undefined' && !ctx.sameValue(onActionH, ctx.null)) {
        if (onActionKind !== 'function') {
          return returnSafeError('registerPanel onAction must be a function when provided');
        }
        retainedOnAction = retain(onActionH);
      }
      retained = retain(renderH);
    } finally {
      if (renderH?.alive) renderH.dispose();
      if (onActionH?.alive) onActionH.dispose();
    }
    let unregistered = false;
    let registeredOnHost = false;
    const renderStructured = async (w: number, h: number): Promise<PluginPanelRenderedOutput> => {
      if (unregistered) {
        throw new Error(`Panel "${id}" has been unregistered`);
      }
      const raw = await callVmFunction(retained, [w, h]);
      return normalizePanelRenderOutput(raw);
    };
    const panel: BridgedPluginPanel = {
      id,
      title,
      hasActions: retainedOnAction !== undefined,
      render: async (w, h) => {
        const rendered = await renderStructured(w, h);
        return rendered.content;
      },
      renderStructured,
      ...(retainedOnAction
        ? {
            onAction: async (actionId: string, payload?: unknown) => {
              if (unregistered) {
                throw new Error(`Panel "${id}" has been unregistered`);
              }
              return callVmFunction(
                retainedOnAction,
                payload === undefined ? [actionId] : [actionId, payload],
              );
            },
          }
        : {}),
      unregister: () => {
        if (unregistered) return;
        unregistered = true;
        release(retained);
        if (retainedOnAction) release(retainedOnAction);
        const idx = panels.indexOf(panel);
        if (idx >= 0) panels.splice(idx, 1);
        if (registeredOnHost) {
          options.host?.onPanelUnregistered?.(panel);
        }
      },
    };
    panels.push(panel);
    try {
      options.host?.onPanelRegistered?.(panel);
      registeredOnHost = true;
      return ctx.newFunction('unregister', () => {
        panel.unregister();
      });
    } catch (err) {
      panel.unregister();
      throw err;
    }
  });

  attachFn(apiObj, 'onEvent', (nameH, handlerH) => {
    const eventName = readTrimmedString(nameH);
    if (!eventName || !handlerH || ctx.typeof(handlerH) !== 'function') {
      return returnSafeError('onEvent requires (eventName, handler)');
    }
    if (eventName.length > MAX_SANDBOX_EVENT_NAME_CHARS) {
      return returnSafeError(`Event name exceeds maximum length (${MAX_SANDBOX_EVENT_NAME_CHARS} chars)`);
    }
    let totalEventListeners = 0;
    for (const listenerSet of eventListeners.values()) {
      totalEventListeners += listenerSet.size;
    }
    if (totalEventListeners >= MAX_SANDBOX_EVENT_SUBSCRIPTIONS) {
      return returnSafeError(`Plugin "${options.pluginId}" exceeded maximum event subscriptions (${MAX_SANDBOX_EVENT_SUBSCRIPTIONS})`);
    }
    const subCheck = isPluginEventSubscriptionAllowed(eventName, options.trustTier, grantedSet);
    if (!subCheck.allowed) {
      return returnStampedRefusal(
        new PluginTierRefusalError(
          subCheck.reason ?? `Plugin "${options.pluginId}" is not permitted to subscribe to event "${eventName.slice(0, 64)}".`,
          'events:read',
          'trusted',
        ),
      );
    }
    const retained = retain(handlerH);
    let set = eventListeners.get(eventName);
    const isNewEvent = !set;
    if (!set) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(retained);
    if (isNewEvent) {
      try {
        options.host?.onEventSubscribed?.(eventName);
      } catch (err) {
        set.delete(retained);
        if (set.size === 0) eventListeners.delete(eventName);
        release(retained);
        throw err;
      }
    }
    return ctx.newFunction('unsubscribe', () => {
      if (set?.delete(retained)) {
        release(retained);
        if (set.size === 0) {
          eventListeners.delete(eventName);
          options.host?.onEventUnsubscribed?.(eventName);
        }
      }
    });
  });

  // Guarded rejected Promise helper (allocates error & checked deferred without throwing across FFI on OOM)
  const rejectPromiseWithError = (err: unknown): QuickJSHandle => {
    const deferred = newCheckedPromise();
    if (!deferred) return ctx.undefined;
    const eh = err instanceof PluginTierRefusalError
      ? stampRefusal(err)
      : newSafeError(err instanceof Error ? err.message : String(err));
    if (!eh) {
      try { deferred.dispose(); } catch { /* disposed or OOM */ }
      return ctx.undefined;
    }
    try {
      deferred.reject(eh);
    } catch {
      hostOom = true;
      try { deferred.dispose(); } catch { /* disposed or OOM */ }
      return ctx.undefined;
    } finally {
      eh.dispose();
    }
    return deferred.handle;
  };

  attachFn(apiObj, 'emitEvent', (nameH, payloadH) => {
    if (disposed || cpuQuarantined || hostOom) {
      return rejectPromiseWithError(new Error(cpuQuarantineReason ?? `Plugin "${options.pluginId}" is disposed`));
    }
    const eventName = readTrimmedString(nameH);
    if (!eventName) {
      return rejectPromiseWithError(new Error('emitEvent requires a non-empty eventName'));
    }
    if (eventName.length > MAX_SANDBOX_EVENT_NAME_CHARS) {
      return rejectPromiseWithError(new Error(`Event name exceeds maximum length (${MAX_SANDBOX_EVENT_NAME_CHARS} chars)`));
    }
    const emitCheck = isPluginEventEmissionAllowed(eventName, options.trustTier);
    if (!emitCheck.allowed) {
      if (options.trustTier !== 'trusted' && eventName !== '*') {
        return rejectPromiseWithError(
          new PluginTierRefusalError(
            emitCheck.reason ?? `Plugin "${options.pluginId}" is not permitted to emit event "${eventName.slice(0, 64)}".`,
            'events:emit',
            'trusted',
          ),
        );
      }
      return rejectPromiseWithError(
        new Error(emitCheck.reason ?? `Plugin "${options.pluginId}" is not permitted to emit event "${eventName.slice(0, 64)}".`),
      );
    }
    if (localPendingEvents >= MAX_SANDBOX_PENDING_EVENTS) {
      return rejectPromiseWithError(
        new Error(`Plugin "${options.pluginId}" exceeded max pending events (${MAX_SANDBOX_PENDING_EVENTS})`),
      );
    }
    const now = Date.now();
    if (now - localEventWindowStartMs >= SANDBOX_EVENT_WINDOW_MS) {
      localEventWindowStartMs = now;
      localEventWindowCount = 0;
    }
    if (localEventWindowCount >= MAX_SANDBOX_EVENTS_PER_WINDOW) {
      return rejectPromiseWithError(
        new Error(
          `Plugin "${options.pluginId}" exceeded event emission rate limit (${MAX_SANDBOX_EVENTS_PER_WINDOW} events per ${SANDBOX_EVENT_WINDOW_MS}ms)`,
        ),
      );
    }

    // Reserve depth & pending slot SYNCHRONOUSLY BEFORE scheduling the microtask so
    // fire-and-forget microtask event loops cannot reset depth/pending back to 0.
    let hostReservation: { readonly inheritedDepth: number; readonly release: () => void } | undefined;
    const inheritedLocalDepth = (localEventDepthStore.getStore() ?? 0) + 1;
    if (options.host?.reserveEventEmit) {
      try {
        hostReservation = options.host.reserveEventEmit(eventName);
      } catch (err) {
        return rejectPromiseWithError(err);
      }
    } else if (inheritedLocalDepth > MAX_SANDBOX_EVENT_DEPTH) {
      return rejectPromiseWithError(
        new Error(`Plugin "${options.pluginId}" event dispatch depth limit (${MAX_SANDBOX_EVENT_DEPTH}) exceeded`),
      );
    }

    let scheduled = false;
    let deferred: QuickJSDeferredPromise | undefined;
    let localPendingIncremented = false;
    try {
      const payload = payloadH ? dumpVm(payloadH) : undefined;
      const checkedDeferred = newCheckedPromise();
      if (!checkedDeferred) {
        hostReservation?.release();
        return ctx.undefined;
      }
      deferred = checkedDeferred;
      pendingDeferreds.set(deferred, undefined);
      localPendingEvents += 1;
      localPendingIncremented = true;
      localEventWindowCount += 1;

      const activeDeferred = deferred;
      const settleRejectArmed = (err: unknown): void => {
        const msg = err instanceof Error ? err.message : String(err);
        const eh = err instanceof PluginTierRefusalError
          ? stampRefusal(err)
          : newSafeError(msg);
        if (eh) {
          try {
            activeDeferred.reject(eh);
          } catch {
            try { activeDeferred.dispose(); } catch { /* disposed or OOM */ }
          } finally {
            eh.dispose();
          }
          return;
        }
        try {
          activeDeferred.reject(ctx.undefined);
        } catch {
          try { activeDeferred.dispose(); } catch { /* disposed or OOM */ }
        }
      };

      void Promise.resolve()
        .then(async () => {
          if (disposed || cpuQuarantined) return;
          if (options.host?.onEventEmitted) {
            await options.host.onEventEmitted(
              eventName,
              payload,
              hostReservation
                ? { inheritedDepth: hostReservation.inheritedDepth, preReservedPending: true }
                : undefined,
            );
          } else {
            await dispatchLocalEvent(eventName, payload, inheritedLocalDepth);
          }
        })
        .then(
          () => {
            if (disposed || cpuQuarantined || !pendingDeferreds.has(activeDeferred)) return;
            runSettledVmStep(() => {
              if (!pendingDeferreds.delete(activeDeferred)) return;
              try {
                activeDeferred.resolve(ctx.undefined);
              } catch (err) {
                settleRejectArmed(err);
              }
            });
          },
          (err: unknown) => {
            if (disposed || cpuQuarantined || !pendingDeferreds.has(activeDeferred)) return;
            runSettledVmStep(() => {
              if (!pendingDeferreds.delete(activeDeferred)) return;
              settleRejectArmed(err);
            });
          },
        )
        .finally(() => {
          localPendingEvents = Math.max(0, localPendingEvents - 1);
          hostReservation?.release();
        });
      scheduled = true;
      return activeDeferred.handle;
    } catch (err) {
      if (!scheduled) {
        if (deferred) {
          pendingDeferreds.delete(deferred);
          try { deferred.dispose(); } catch { /* disposed or OOM */ }
        }
        if (localPendingIncremented) {
          localPendingEvents = Math.max(0, localPendingEvents - 1);
        }
        hostReservation?.release();
      }
      throw err;
    }
  });

  const uiObj = ctx.newObject();
  try {
    attachFn(uiObj, 'notify', (msgH, lvlH) => {
      const rawLvl = lvlH ? dumpVm(lvlH) : undefined;
      options.host?.ui?.notify?.(
        msgH ? String(dumpVm(msgH) ?? '') : '',
        rawLvl === undefined || rawLvl === null ? undefined : String(rawLvl),
      );
    });
    attachFn(uiObj, 'setStatus', (kH, tH) => {
      options.host?.ui?.setStatus?.(
        kH ? String(dumpVm(kH)) : '',
        tH ? String(dumpVm(tH)) : '',
      );
    });
    attachFn(uiObj, 'setWidget', (idH, contentH) => {
      options.host?.ui?.setWidget?.(
        idH ? String(dumpVm(idH)) : '',
        contentH ? String(dumpVm(contentH)) : '',
      );
    });
    const bridgeAsyncUi = (
      name: string,
      fn: (...fnArgs: QuickJSHandle[]) => Promise<unknown>,
    ): void => {
      attachFn(uiObj, name, (...fnArgs) => {
        if (disposed || cpuQuarantined || hostOom) {
          return returnSafeError(cpuQuarantineReason ?? `Plugin "${options.pluginId}" is disposed`);
        }
        if (activeUiPromptWaits >= MAX_SANDBOX_CONCURRENT_UI_PROMPTS) {
          return rejectPromiseWithError(
            new Error(
              `Plugin "${options.pluginId}" exceeded concurrent UI prompt limit (${MAX_SANDBOX_CONCURRENT_UI_PROMPTS}).`,
            ),
          );
        }
        const now = Date.now();
        if (now - uiPromptWindowStartMs >= SANDBOX_UI_PROMPT_WINDOW_MS) {
          uiPromptWindowStartMs = now;
          uiPromptWindowCount = 0;
        }
        if (uiPromptWindowCount >= MAX_SANDBOX_UI_PROMPTS_PER_WINDOW) {
          return rejectPromiseWithError(
            new Error(
              `Plugin "${options.pluginId}" exceeded UI prompt rate limit (${MAX_SANDBOX_UI_PROMPTS_PER_WINDOW} prompts per ${SANDBOX_UI_PROMPT_WINDOW_MS}ms).`,
            ),
          );
        }
        const deferred = newCheckedPromise();
        if (!deferred) {
          return ctx.undefined;
        }
        uiPromptWindowCount += 1;
        let uiWaitActive = true;
        activeUiPromptWaits += 1;
        notifyWaitStateChanged();
        const endUiWait = (): void => {
          if (!uiWaitActive) return;
          uiWaitActive = false;
          activeUiPromptWaits = Math.max(0, activeUiPromptWaits - 1);
          notifyWaitStateChanged();
        };
        pendingDeferreds.set(deferred, endUiWait);
        const settleRejectArmed = (err: unknown): void => {
          const msg = err instanceof Error ? err.message : String(err);
          const eh = newSafeError(msg);
          if (eh) {
            try {
              deferred.reject(eh);
            } catch {
              try { deferred.dispose(); } catch { /* disposed or OOM */ }
            } finally {
              eh.dispose();
            }
            return;
          }
          try {
            deferred.reject(ctx.undefined);
          } catch {
            try { deferred.dispose(); } catch { /* disposed or OOM */ }
          }
        };
        let hostPromise: Promise<unknown>;
        try {
          hostPromise = fn(...fnArgs);
        } catch (err) {
          endUiWait();
          if (pendingDeferreds.delete(deferred)) {
            settleRejectArmed(err);
          }
          return deferred.handle;
        }
        void hostPromise
          .then((val) => {
            endUiWait();
            if (disposed || cpuQuarantined || !pendingDeferreds.has(deferred)) return;
            runSettledVmStep(() => {
              if (!pendingDeferreds.delete(deferred)) return;
              try {
                const h = toQuickJsValue(ctx, val);
                try {
                  deferred.resolve(h);
                } finally {
                  h.dispose();
                }
              } catch (err) {
                settleRejectArmed(err);
              }
            });
          })
          .catch((err: unknown) => {
            endUiWait();
            if (disposed || cpuQuarantined || !pendingDeferreds.has(deferred)) return;
            runSettledVmStep(() => {
              if (!pendingDeferreds.delete(deferred)) return;
              settleRejectArmed(err);
            });
          });
        return deferred.handle;
      });
    };
    bridgeAsyncUi('select', async (promptH, choicesH) => {
      const prompt = promptH ? String(dumpVm(promptH)) : '';
      const rawChoices = choicesH ? dumpVm(choicesH) : [];
      const choices = Array.isArray(rawChoices) ? rawChoices.map(String) : [];
      return options.host?.ui?.select ? options.host.ui.select(prompt, choices) : undefined;
    });
    bridgeAsyncUi('confirm', async (promptH) => {
      const prompt = promptH ? String(dumpVm(promptH)) : '';
      return options.host?.ui?.confirm ? options.host.ui.confirm(prompt) : false;
    });
    bridgeAsyncUi('input', async (promptH) => {
      const prompt = promptH ? String(dumpVm(promptH)) : '';
      return options.host?.ui?.input ? options.host.ui.input(prompt) : undefined;
    });
    ctx.setProp(apiObj, 'ui', uiObj);
  } finally {
    uiObj.dispose();
  }

  // Guarded Host I/O Bridges (`api.fs`, `api.fetch`, `api.exec`) with strict capability & tier enforcement
  const bridgeAsyncHost = (
    target: QuickJSHandle,
    name: string,
    prepare: (...fnArgs: QuickJSHandle[]) => () => Promise<unknown>,
  ): void => {
    attachFn(target, name, (...fnArgs) => {
      if (disposed || cpuQuarantined || hostOom) {
        return returnSafeError(cpuQuarantineReason ?? `Plugin "${options.pluginId}" is disposed`);
      }
      if (activeHostIoWaits >= MAX_SANDBOX_CONCURRENT_HOST_CALLS) {
        return rejectPromiseWithError(
          new Error(
            `Plugin "${options.pluginId}" exceeded concurrent host call limit (${MAX_SANDBOX_CONCURRENT_HOST_CALLS}).`,
          ),
        );
      }
      const now = Date.now();
      if (now - hostCallWindowStartMs >= SANDBOX_HOST_CALL_WINDOW_MS) {
        hostCallWindowStartMs = now;
        hostCallWindowCount = 0;
      }
      if (hostCallWindowCount >= MAX_SANDBOX_HOST_CALLS_PER_WINDOW) {
        return rejectPromiseWithError(
          new Error(
            `Plugin "${options.pluginId}" exceeded host call rate limit (${MAX_SANDBOX_HOST_CALLS_PER_WINDOW} calls per ${SANDBOX_HOST_CALL_WINDOW_MS}ms).`,
          ),
        );
      }
      let run: () => Promise<unknown>;
      try {
        run = prepare(...fnArgs);
      } catch (err) {
        return rejectPromiseWithError(err);
      }
      const deferred = newCheckedPromise();
      if (!deferred) {
        return ctx.undefined;
      }
      hostCallWindowCount += 1;
      let hostIoWaitActive = true;
      activeHostIoWaits += 1;
      notifyWaitStateChanged();
      const endHostIoWait = (): void => {
        if (!hostIoWaitActive) return;
        hostIoWaitActive = false;
        activeHostIoWaits = Math.max(0, activeHostIoWaits - 1);
        notifyWaitStateChanged();
      };
      pendingDeferreds.set(deferred, endHostIoWait);
      const settleRejectArmed = (err: unknown): void => {
        const eh = err instanceof PluginTierRefusalError
          ? stampRefusal(err)
          : newSafeError(err instanceof Error ? err.message : String(err));
        if (eh) {
          try {
            deferred.reject(eh);
          } catch {
            try { deferred.dispose(); } catch { /* disposed or OOM */ }
          } finally {
            eh.dispose();
          }
          return;
        }
        try {
          deferred.reject(ctx.undefined);
        } catch {
          try { deferred.dispose(); } catch { /* disposed or OOM */ }
        }
      };
      void Promise.resolve()
        .then(() => {
          if (disposed || cpuQuarantined || !pendingDeferreds.has(deferred)) {
            return undefined;
          }
          return run();
        })
        .then((val) => {
          endHostIoWait();
          if (disposed || cpuQuarantined || !pendingDeferreds.has(deferred)) return;
          runSettledVmStep(() => {
            if (!pendingDeferreds.delete(deferred)) return;
            try {
              const h = toQuickJsValue(ctx, val);
              try {
                deferred.resolve(h);
              } finally {
                h.dispose();
              }
            } catch (err) {
              settleRejectArmed(err);
            }
          });
        })
        .catch((err: unknown) => {
          endHostIoWait();
          if (disposed || cpuQuarantined || !pendingDeferreds.has(deferred)) return;
          runSettledVmStep(() => {
            if (!pendingDeferreds.delete(deferred)) return;
            settleRejectArmed(err);
          });
        });
      return deferred.handle;
    });
  };

  const resolveAllowedWorkspaceRoot = (): string | undefined => {
    const live = options.getWorkspaceRoot?.();
    if (typeof live === 'string' && live.trim().length > 0) return live.trim();
    return options.workspaceRoot;
  };

  const checkAllowedPath = (
    relPath: string,
    capability: 'filesystem.read' | 'filesystem.write' = 'filesystem.read',
  ): string =>
    assertPluginAllowedPath(
      options.pluginId,
      relPath,
      options.allowedPaths,
      options.trustTier,
      capability,
      resolveAllowedWorkspaceRoot(),
    );

  const checkAllowedDomain = (rawUrl: string): void => {
    assertPluginAllowedDomain(options.pluginId, rawUrl, options.allowedDomains);
  };

  const assertHostCap = (cap: PluginCapability, requiredTier: PluginTrustTier): void => {
    if (requiredTier === 'trusted' && options.trustTier !== 'trusted') {
      throw new PluginTierRefusalError(
        `Plugin "${options.pluginId}" requires "trusted" tier for capability "${cap}" (current tier: ${options.trustTier}).`,
        cap,
        'trusted',
      );
    }
    if (!grantedSet.has(cap)) {
      throw new PluginTierRefusalError(
        `Plugin "${options.pluginId}" lacks capability "${cap}" (tier: ${options.trustTier}).`,
        cap,
        requiredTier,
      );
    }
  };

  const fsObj = ctx.newObject();
  try {
    bridgeAsyncHost(fsObj, 'readText', (relPathH) => {
      assertHostCap('filesystem.read', 'untrusted');
      const rawPath = relPathH ? dumpVm(relPathH) : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error('api.fs.readText requires a non-empty relative path string');
      }
      const relPath = checkAllowedPath(rawPath.trim(), 'filesystem.read');
      const handler = options.host?.hostFsRead;
      if (!handler) {
        throw new Error('Host filesystem read bridge is not configured');
      }
      return async () => handler(options.pluginId, relPath);
    });

    bridgeAsyncHost(fsObj, 'writeText', (relPathH, contentH) => {
      assertHostCap('filesystem.write', 'trusted');
      const rawPath = relPathH ? dumpVm(relPathH) : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error('api.fs.writeText requires a non-empty relative path string');
      }
      if (!contentH || ctx.typeof(contentH) !== 'string') {
        throw new Error('api.fs.writeText requires a string content argument');
      }
      const contentLen = readVmStringLength(ctx, contentH);
      if (contentLen > MAX_PLUGIN_HOST_FS_BYTES) {
        throw new Error(`api.fs.writeText content exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte limit`);
      }
      const rawContent = dumpVm(contentH);
      if (typeof rawContent !== 'string') {
        throw new Error('api.fs.writeText requires a string content argument');
      }
      if (Buffer.byteLength(rawContent, 'utf8') > MAX_PLUGIN_HOST_FS_BYTES) {
        throw new Error(`api.fs.writeText content exceeds ${MAX_PLUGIN_HOST_FS_BYTES} byte limit`);
      }
      const relPath = checkAllowedPath(rawPath.trim(), 'filesystem.write');
      const handler = options.host?.hostFsWrite;
      if (!handler) {
        throw new Error('Host filesystem write bridge is not configured');
      }
      return async () => {
        await handler(options.pluginId, relPath, rawContent);
      };
    });

    bridgeAsyncHost(fsObj, 'listDir', (relPathH) => {
      assertHostCap('filesystem.read', 'untrusted');
      const rawPath = relPathH ? dumpVm(relPathH) : undefined;
      if (rawPath !== undefined && rawPath !== null && (typeof rawPath !== 'string' || rawPath.includes('\0'))) {
        throw new Error('api.fs.listDir path must be a string when provided');
      }
      const trimmedPath = typeof rawPath === 'string' && rawPath.trim().length > 0 ? rawPath.trim() : undefined;
      const normalizedPath = checkAllowedPath(trimmedPath ?? '.', 'filesystem.read');
      const relPath = trimmedPath === undefined || normalizedPath === '.' ? undefined : normalizedPath;
      const handler = options.host?.hostFsListDir;
      if (!handler) {
        throw new Error('Host filesystem listDir bridge is not configured');
      }
      return async () => [...(await handler(options.pluginId, relPath))];
    });

    bridgeAsyncHost(fsObj, 'exists', (relPathH) => {
      assertHostCap('filesystem.read', 'untrusted');
      const rawPath = relPathH ? dumpVm(relPathH) : undefined;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error('api.fs.exists requires a non-empty relative path string');
      }
      const relPath = checkAllowedPath(rawPath.trim(), 'filesystem.read');
      const handler = options.host?.hostFsExists;
      if (!handler) {
        throw new Error('Host filesystem exists bridge is not configured');
      }
      return async () => Boolean(await handler(options.pluginId, relPath));
    });

    ctx.setProp(apiObj, 'fs', fsObj);
  } finally {
    fsObj.dispose();
  }

  bridgeAsyncHost(apiObj, 'fetch', (urlH, initH) => {
    assertHostCap('network.outbound', 'trusted');
    const rawUrl = urlH ? dumpVm(urlH) : undefined;
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      throw new Error('api.fetch requires a non-empty URL string');
    }
    const url = rawUrl.trim();
    checkAllowedDomain(url);
    let fetchInit: PluginHostFetchInit | undefined;
    if (isNonNullObject(initH)) {
      const bodyPropH = ctx.getProp(initH, 'body');
      try {
        if (ctx.typeof(bodyPropH) === 'string' && readVmStringLength(ctx, bodyPropH) > MAX_PLUGIN_HOST_FETCH_BYTES) {
          throw new Error(`api.fetch request body exceeds ${MAX_PLUGIN_HOST_FETCH_BYTES} byte limit`);
        }
      } finally {
        bodyPropH.dispose();
      }
      const dumped = dumpVm(initH);
      if (dumped && typeof dumped === 'object' && !Array.isArray(dumped)) {
        const rec = dumped as Record<string, unknown>;
        let safeHeaders: Record<string, string> | undefined;
        if (rec['headers'] && typeof rec['headers'] === 'object' && !Array.isArray(rec['headers'])) {
          safeHeaders = {};
          for (const [k, v] of Object.entries(rec['headers'] as Record<string, unknown>)) {
            if (FORBIDDEN_DUMP_KEYS.has(k)) continue;
            const trimmedKey = k.trim();
            const lowerKey = trimmedKey.toLowerCase();
            if (!trimmedKey || FORBIDDEN_PLUGIN_FETCH_HEADERS.has(lowerKey) || /[\r\n\0]/.test(trimmedKey)) {
              continue;
            }
            if (typeof v === 'string' && !/[\r\n\0]/.test(v)) {
              safeHeaders[trimmedKey] = v;
            }
          }
        }
        const method = typeof rec['method'] === 'string' && rec['method'].trim() ? rec['method'].trim().toUpperCase() : undefined;
        const body = typeof rec['body'] === 'string' ? rec['body'] : undefined;
        if (body !== undefined && Buffer.byteLength(body, 'utf8') > MAX_PLUGIN_HOST_FETCH_BYTES) {
          throw new Error(`api.fetch request body exceeds ${MAX_PLUGIN_HOST_FETCH_BYTES} byte limit`);
        }
        const timeoutMs = typeof rec['timeoutMs'] === 'number' && Number.isFinite(rec['timeoutMs']) && rec['timeoutMs'] > 0
          ? Math.min(MAX_PLUGIN_HOST_FETCH_TIMEOUT_MS, Math.max(100, Math.floor(rec['timeoutMs'])))
          : undefined;
        fetchInit = {
          ...(method !== undefined ? { method } : {}),
          ...(safeHeaders !== undefined ? { headers: safeHeaders } : {}),
          ...(body !== undefined ? { body } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
      }
    }
    if (options.allowedDomains && options.allowedDomains.length > 0) {
      fetchInit = {
        ...(fetchInit ?? {}),
        allowedDomains: options.allowedDomains,
      };
    }
    const handler = options.host?.hostFetch;
    if (!handler) {
      throw new Error('Host outbound fetch bridge is not configured');
    }
    return async () => handler(options.pluginId, url, fetchInit);
  });

  bridgeAsyncHost(apiObj, 'exec', (commandH, argsH, optsH) => {
    assertHostCap('shell.exec', 'trusted');
    const rawCommand = commandH ? dumpVm(commandH) : undefined;
    if (typeof rawCommand !== 'string' || !rawCommand.trim() || rawCommand.includes('\0')) {
      throw new Error('api.exec requires a non-empty command string');
    }
    const command = rawCommand.trim();
    let execArgs: string[] | undefined;
    if (argsH && ctx.typeof(argsH) !== 'undefined' && !ctx.sameValue(argsH, ctx.null)) {
      const dumpedArgs = dumpVm(argsH);
      if (!Array.isArray(dumpedArgs)) {
        throw new Error('api.exec args must be an array of strings when provided');
      }
      execArgs = [];
      for (const a of dumpedArgs) {
        if (typeof a !== 'string' || a.includes('\0')) {
          throw new Error('api.exec args entries must be strings without NUL bytes');
        }
        execArgs.push(a);
      }
    }
    let execOpts: PluginHostExecOptions | undefined;
    if (isNonNullObject(optsH)) {
      const dumpedOpts = dumpVm(optsH);
      if (dumpedOpts && typeof dumpedOpts === 'object' && !Array.isArray(dumpedOpts)) {
        const rec = dumpedOpts as Record<string, unknown>;
        const cwd = typeof rec['cwd'] === 'string' && rec['cwd'].trim() && !rec['cwd'].includes('\0')
          ? rec['cwd'].trim()
          : undefined;
        const timeoutMs = typeof rec['timeoutMs'] === 'number' && Number.isFinite(rec['timeoutMs']) && rec['timeoutMs'] > 0
          ? Math.min(MAX_PLUGIN_HOST_EXEC_TIMEOUT_MS, Math.max(100, Math.floor(rec['timeoutMs'])))
          : undefined;
        execOpts = {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
      }
    }
    const handler = options.host?.hostExec;
    if (!handler) {
      throw new Error('Host exec bridge is not configured');
    }
    return async () => handler(options.pluginId, command, execArgs, execOpts);
  });

  // Evaluate bundled CJS plugin inside an isolated wrapper with NO host globals
  const wrappedCode = `(function() {
    var module = { exports: {} };
    var exports = module.exports;
    ${code}
    return module.exports;
  })()`;

  let deactivateHandle: QuickJSHandle | undefined;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    activeUiPromptWaits = 0;
    activeHostIoWaits = 0;
    waitStateListeners.clear();
    activeCpuBudgets.clear();
    const disposeErr = new Error(cpuQuarantineReason ?? `Plugin "${options.pluginId}" disposed`);
    for (const reject of [...disposeRejectors]) {
      try { reject(disposeErr); } catch { /* ignore */ }
    }
    disposeRejectors.clear();
    refusalRegistry.clear();
    if (!wasmFault) {
      cancelPendingDeferreds();
      for (const h of [...retainedHandles]) {
        try { h.dispose(); } catch { /* ignore */ }
      }
      retainedHandles.clear();
      eventListeners.clear();
      try { apiObj.dispose(); } catch { /* ignore */ }
      try { if (intrinsicIsArrayHandle?.alive) intrinsicIsArrayHandle.dispose(); } catch { /* ignore */ }
      try { if (intrinsicPromiseThenHandle?.alive) intrinsicPromiseThenHandle.dispose(); } catch { /* ignore */ }
      try { ctx.dispose(); } catch { /* ignore */ }
      try { runtime.dispose(); } catch { /* ignore */ }
    } else {
      pendingDeferreds.clear();
      retainedHandles.clear();
      eventListeners.clear();
    }
  };
  disposeImpl = dispose;

  try {
    const activationStart = performance.now();
    const activationDeadline = activationStart + timeoutMs;
    deadlineTripped = false;
    activeDeadline = activationDeadline;
    let evalRes: ReturnType<typeof ctx.evalCode>;
    try {
      evalRes = ctx.evalCode(wrappedCode, `${options.pluginId}.cjs`);
    } finally {
      recordCpuBurn(performance.now(), Math.max(0, performance.now() - activationStart), false);
    }
    if (evalRes.error) {
      const trippedBeforeDump = isInterrupted();
      let dumped: unknown;
      try {
        dumped = hostOom
          ? `Plugin "${options.pluginId}" exceeded memory limit`
          : trippedBeforeDump
            ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
            : dumpVm(evalRes.error);
      } finally {
        evalRes.error.dispose();
      }
      const errMsg =
        dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
          ? ((dumped as Record<string, unknown>)['message'] as string)
          : String(dumped);
      throw rethrowIfStamped(new Error(errMsg));
    }
    const exportsHandle = evalRes.value;
    let activateH: QuickJSHandle | undefined;
    let defaultH: QuickJSHandle | undefined;
    let resolvedActivate: QuickJSHandle | undefined;
    let activationResultHandle: QuickJSHandle | undefined;
    try {
      if (isNonNullObject(exportsHandle) || ctx.typeof(exportsHandle) === 'function') {
        activateH = ctx.getProp(exportsHandle, 'activate');
        defaultH = ctx.getProp(exportsHandle, 'default');
        resolvedActivate =
          ctx.typeof(activateH) === 'function'
            ? activateH
            : isNonNullObject(defaultH)
              ? ctx.getProp(defaultH, 'activate')
              : ctx.typeof(defaultH) === 'function'
                ? defaultH
                : undefined;

        const deactH = ctx.getProp(exportsHandle, 'deactivate');
        try {
          if (ctx.typeof(deactH) === 'function') {
            deactivateHandle = retain(deactH);
          } else if (isNonNullObject(defaultH)) {
            const defaultDeactH = ctx.getProp(defaultH, 'deactivate');
            try {
              if (ctx.typeof(defaultDeactH) === 'function') {
                deactivateHandle = retain(defaultDeactH);
              }
            } finally {
              defaultDeactH.dispose();
            }
          }
        } finally {
          deactH.dispose();
        }
      }

      if (resolvedActivate && ctx.typeof(resolvedActivate) === 'function') {
        const actCallStart = performance.now();
        const callRes = ctx.callFunction(resolvedActivate, ctx.undefined, apiObj);
        recordCpuBurn(performance.now(), Math.max(0, performance.now() - actCallStart), false);
        if (callRes.error) {
          const trippedBeforeDump = isInterrupted();
          let dumped: unknown;
          try {
            dumped = hostOom
              ? `Plugin "${options.pluginId}" exceeded memory limit`
              : trippedBeforeDump
                ? `Plugin "${options.pluginId}" timed out after ${timeoutMs}ms`
                : dumpVm(callRes.error);
          } finally {
            callRes.error.dispose();
          }
          const errMsg =
            dumped && typeof dumped === 'object' && typeof (dumped as Record<string, unknown>)['message'] === 'string'
              ? ((dumped as Record<string, unknown>)['message'] as string)
              : String(dumped);
          throw rethrowIfStamped(new Error(errMsg));
        }
        activationResultHandle = callRes.value;
      }
    } finally {
      // Dispose ALL activation lookup handles & disarm deadline synchronously BEFORE awaiting any async promise
      if (resolvedActivate && resolvedActivate !== activateH && resolvedActivate !== defaultH) resolvedActivate.dispose();
      activateH?.dispose();
      defaultH?.dispose();
      exportsHandle.dispose();
      activeDeadline = 0;
    }
    if (hostOom) {
      if (activationResultHandle && activationResultHandle.alive) {
        try { activationResultHandle.dispose(); } catch { /* ignore */ }
      }
      throw new Error(`Plugin "${options.pluginId}" exceeded memory limit`);
    }
    if (activationResultHandle) {
      await unwrapVmHandle(activationResultHandle, activationDeadline);
    }
    if (hostOom) {
      throw new Error(`Plugin "${options.pluginId}" exceeded memory limit`);
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (err instanceof WebAssembly.RuntimeError || /out of bounds memory access/i.test(errMsg)) {
      wasmFault = true;
    }
    dispose();
    throw err;
  }

  return {
    pluginId: options.pluginId,
    trustTier: options.trustTier,
    grantedCapabilities: capRes.granted,
    commands,
    tools,
    providers,
    virtualModels,
    gatewayMethods,
    channels,
    hooks,
    panels,
    get disposed(): boolean {
      return disposed;
    },
    emitEvent: async (eventName, payload) => {
      await dispatchLocalEvent(eventName, payload);
    },
    deactivate: async () => {
      if (deactivateHandle && !disposed) {
        try {
          await callVmFunction(deactivateHandle, []);
        } finally {
          dispose();
        }
      } else {
        dispose();
      }
    },
    dispose,
  };
}
