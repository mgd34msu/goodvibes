import { isAbsolute, resolve, sep } from 'node:path';
import type { AttachmentRecord, DriverId, DriverStatusRecord, PermissionMode, ReasoningEffort, RiskClass, ToolActivitySummary } from '@goodvibes/contracts';
import type { TurnInputParty } from '@goodvibes/policy';
import { resolvePathThroughSymlinks, type SpawnSandboxPolicy } from '@goodvibes/sandbox';
import { redactLocalText } from '@goodvibes/redaction';
import type { DriverMcpServerSpec } from './env.ts';
export { redactLocalText };

export {
  ACP_STARTED_FOR_ENV,
  AMBIENT_API_KEY_STRIP_KEYS,
  buildAcpHarnessEnv,
  buildClaudeHarnessEnv,
  buildCodexHarnessEnv,
  buildConciseHarnessAppendPrompt,
  buildMuseHarnessEnv,
  buildNonOwnerPartyEnv,
  buildOpenCodeAcpHarnessEnv,
  buildOpenCodeHarnessEnv,
  CLAUDE_SUBSCRIPTION_STRIP_KEYS,
  collectAllowedSecretEnvKeys,
  collectPreservedSecretEnvKeys,
  FORBIDDEN_MCP_ENV_KEYS_UPPER,
  FORBIDDEN_MCP_RECORD_KEYS,
  isForbiddenMcpEnvName,
  isNonOwnerTurn,
  isRateLimitOrQuotaError,
  MAX_HARNESS_APPEND_PROMPT_CHARS,
  NESTED_HOST_SESSION_ENV_KEYS,
  OPENCODE_ALLOWED_LLM_API_KEYS,
  resolveEffectiveTurnInputParty,
  resolvePathPreservingSymlinksBeforeDotDot,
  resolveHarnessSandboxBinds,
  resolveIsolatedHarnessProfileDir,
  resolveSafeProbeCwd,
  sanitizeMcpServers,
  sanitizeSubscriptionCliEnv,
  type DriverMcpServerSpec,
} from './env.ts';
export {
  ANTIGRAVITY_HARNESS_PAUSED,
  discoverHostedHarnesses,
  getKnownBinarySearchDirs,
  isAntigravityBinaryPath,
  isHarnessPaused,
  isPausedAntigravityArgv,
  isPausedAntigravityCommand,
  KNOWN_ACP_CANDIDATES,
  resolveHarnessBinary,
  type DiscoveredHarness,
} from './discovery.ts';
export {
  createHarnessApprovalRouter,
  detectUnverifiableCommand,
  evaluateHostedHarnessPolicyDeny,
  extractHarnessApprovalTargets,
  hasHarnessWritePayload,
  hasRawInputCommandPayload,
  normalizeHarnessRawInputForPolicy,
  parsePatchTargetPaths,
  resolveEffectiveHarnessRiskClass,
  type CreateHarnessApprovalRouterOptions,
  type HarnessApprovalDecision,
  type HarnessApprovalInput,
  type HarnessApprovalKind,
  type HarnessApprovalMode,
  type HarnessApprovalTargets,
} from './approval-router.ts';
export {
  HARNESS_MODELS_CACHE_TTL_MS,
  HARNESS_USAGE_CACHE_TTL_MS,
  HarnessProviderService,
} from './provider-service.ts';

export interface DriverApprovalRequest {
  readonly callId: string;
  readonly toolName: string;
  readonly riskClass: RiskClass;
  readonly summary: string;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  readonly kind?: 'command' | 'file-change' | 'permissions' | 'tool' | undefined;
  readonly acpKind?: string | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly unverifiableReason?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DriverApprovalOutcome {
  readonly approved: boolean;
  readonly scope?: 'once' | 'session' | 'workspace' | 'always' | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
  readonly additionalContext?: string | undefined;
  readonly isolateNetwork?: boolean | undefined;
}

export interface DriverTurnUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly costUsd?: number | undefined;
}

export interface DriverTurnCallbacks {
  readonly onDelta: (delta: string) => void;
  readonly onThinkingDelta?: ((delta: string) => void) | undefined;
  readonly onToolCall: (tool: ToolActivitySummary) => void;
  readonly onToolResult:
    | ((
        callId: string,
        status: 'done' | 'error' | 'cancelled',
        detail?: string,
        error?: string,
      ) => void)
    | ((
        callId: string,
        status: 'done' | 'error' | 'cancelled',
        detail?: string,
        error?: string,
      ) => string | undefined | Promise<string | undefined | void>);
  readonly onApproval: (req: DriverApprovalRequest, signal?: AbortSignal) => Promise<boolean>;
  readonly onApprovalDetailed?: ((req: DriverApprovalRequest, signal?: AbortSignal) => Promise<DriverApprovalOutcome>) | undefined;
  readonly onUsage?: ((usage: DriverTurnUsage) => void) | undefined;
  readonly onUsageLimitsUpdate?: ((limits: DriverUsageLimits) => void) | undefined;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
}

export interface DriverTurnResult {
  readonly content: string;
  readonly cancelled: boolean;
  readonly usage?: DriverTurnUsage | undefined;
}

export interface DriverHistoryMessage {
  readonly id?: string | undefined;
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly content: string;
}

export interface DriverSessionOptions {
  readonly sessionId: string;
  readonly cwd: string;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly acpAgentId?: string | undefined;
  readonly model?: string | undefined;
  readonly permissionMode?: PermissionMode | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly systemPrompt?: string | undefined;
  readonly history?: ReadonlyArray<{ readonly role: 'user' | 'assistant' | 'system'; readonly content: string }> | undefined;
  readonly mcpServers?: readonly DriverMcpServerSpec[] | undefined;
  readonly resumeSessionId?: string | undefined;
  readonly profileId?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly maxTurns?: number | undefined;
  readonly approvalMode?: 'interactive' | 'autonomous' | undefined;
  readonly turnInputParty?: TurnInputParty | undefined;
}

export interface DriverSession {
  readonly driverId: DriverId;
  readonly sessionId: string;
  sendTurn(
    prompt: string,
    callbacks: DriverTurnCallbacks,
    signal: AbortSignal,
  ): Promise<DriverTurnResult>;
  steer?(prompt: string): Promise<void>;
  interrupt(): Promise<void>;
  setModel?(model: string): Promise<void>;
  readonly setReasoningEffort?: ((effort: ReasoningEffort | undefined) => Promise<void> | void) | undefined;
  rollback?(turns: number): Promise<boolean>;
  replaceHistory?(messages: readonly DriverHistoryMessage[]): void | Promise<void>;
  stop(): Promise<void>;
}

export interface DriverUsageWindow {
  readonly label: string;
  readonly usedPct: number;
  readonly durationMinutes?: number | undefined;
  readonly resetsAt?: string | undefined;
}

export interface DriverUsageLimits {
  readonly driverId: DriverId;
  readonly available: boolean;
  readonly partial?: boolean | undefined;
  readonly probeFailed?: boolean | undefined;
  readonly unauthenticated?: boolean | undefined;
  readonly tier?: string | undefined;
  readonly accountEmail?: string | undefined;
  readonly summary?: string | undefined;
  readonly windows: readonly DriverUsageWindow[];
}

export interface DriverModelInfo {
  readonly id: string;
  readonly displayName: string;
  readonly providerId?: string | undefined;
  readonly effortLevels?: readonly string[] | undefined;
  readonly defaultEffort?: string | undefined;
}

export interface DriverAuthStatus {
  readonly driverId: DriverId;
  readonly loggedIn: boolean;
  readonly supported: boolean;
  readonly email?: string | undefined;
  readonly subscriptionType?: string | undefined;
  readonly planLabel?: string | undefined;
  readonly detail?: string | undefined;
}

export interface DriverAuthFlowSnapshot {
  readonly flowId: string;
  readonly driverId: DriverId;
  readonly method: string;
  readonly status: 'pending' | 'awaiting_url' | 'awaiting_code' | 'succeeded' | 'failed' | 'cancelled';
  readonly authUrl?: string | undefined;
  readonly acceptsCode?: boolean | undefined;
  readonly error?: string | undefined;
  readonly startedAt: number;
}

export interface AgentDriver {
  readonly id: DriverId;
  readonly displayName: string;
  readonly e2eTestingPaused?: boolean | undefined;
  readonly testingNote?: string | undefined;
  readonly capabilities: DriverStatusRecord['capabilities'];
  probeStatus(): Promise<DriverStatusRecord>;
  probeUsage?(options?: { readonly profileId?: string | undefined; readonly providerId?: string | undefined }): Promise<DriverUsageLimits>;
  probeModels?(options?: { readonly profileId?: string | undefined }): Promise<readonly DriverModelInfo[]>;
  authStatus?(options?: { readonly profileId?: string | undefined }): Promise<DriverAuthStatus>;
  startAuthLogin?(options?: { readonly method?: string | undefined; readonly profileId?: string | undefined; readonly remote?: boolean | undefined }): Promise<DriverAuthFlowSnapshot>;
  getAuthFlow?(flowId: string): DriverAuthFlowSnapshot | undefined;
  submitAuthCode?(flowId: string, code: string): Promise<DriverAuthFlowSnapshot>;
  cancelAuthLogin?(flowId: string): Promise<boolean>;
  logoutAuth?(options?: { readonly profileId?: string | undefined }): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }>;
  rebuildSessionHistory?(sessionId: string, messages: readonly DriverHistoryMessage[]): boolean | Promise<boolean>;
  resetSessionHistory?(sessionId: string, messages?: readonly DriverHistoryMessage[]): boolean | Promise<boolean>;
  dispose?(): void;
  startSession(options: DriverSessionOptions): Promise<DriverSession>;
}

/**
 * Provider-family compatibility matrix to protect user subscriptions from bans
 * (never route a Claude model through Codex, or a Gemini model through Claude Code).
 *
 * When a model carries an explicit `<prefix>/...` provider prefix, ONLY direct vendor
 * prefixes (`anthropic`, `openai`, `openai-codex`, `google`, `gemini`, `meta`) map to a
 * vendor family; every cloud/router/local/custom prefix (`amazon-bedrock/`, `anthropic-vertex/`,
 * `openrouter/`, `lm-studio/`, `litellm/`, `zenmux-anthropic/`, `my-proxy/`, etc.) returns
 * `undefined` so it stays on GoodVibes Native instead of being hijacked into a vendor CLI harness.
 */
const DIRECT_VENDOR_PREFIX_FAMILY: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  'openai-codex': 'openai',
  google: 'google',
  gemini: 'google',
  meta: 'meta',
};

const COLON_PROVIDER_PREFIX_RE = /^([a-z0-9][a-z0-9._-]{1,31}):(.+)$/;
const BEDROCK_MODEL_RE =
  /^(?:(?:global|us-gov|us|eu|apac|ap|jp|au|ca)\.)?(?:anthropic|meta|amazon|cohere|mistral|ai21|stability|deepseek|openai|google|qwen|writer|luma|twelvelabs)\./;

const COLON_NON_DIRECT_PROVIDERS: ReadonlySet<string> = new Set([
  'ollama',
  'ollama-cloud',
  'lm-studio',
  'lmstudio',
  'llama-cpp',
  'vllm',
  'sglang',
  'amazon-bedrock',
  'amazon-bedrock-mantle',
  'bedrock',
  'anthropic-vertex',
  'vertex',
  'openrouter',
  'litellm',
  'github-copilot',
  'copilot',
  'copilot-proxy',
  'opencode',
  'opencode-zen',
  'opencode-go',
  'vercel-ai-gateway',
  'cloudflare-ai-gateway',
  'zenmux',
  'zenmux-anthropic',
  'groq',
  'together',
  'fireworks',
  'deepinfra',
  'venice',
  'huggingface',
  'nvidia',
  'microsoft-foundry',
  'azure',
  'azure-openai',
  'aihubmix',
  'synthetic',
  'llm7',
  'xai',
  'deepseek',
  'mistral',
  'cohere',
  'perplexity',
  'cerebras',
  'sambanova',
  'moonshot',
  'kimi-code',
  'zhipu',
  'zai',
  'zai-coding',
  'qwen',
  'qwen-token-plan',
  'minimax',
  'stepfun',
  'qianfan',
  'inceptionlabs',
  'xiaomi',
  'xiaomi-token-plan',
  'novita',
  'nebius',
  'baseten',
  'chutes',
  'hyperbolic',
  'featherless',
  'siliconflow',
  'dashscope',
  'volcengine',
]);

const MODEL_FAMILY_TOKEN_RE = /(?:claude|gpt-|gemini|llama|muse|codex)|^o[134](?:$|[-.])/;
const BARE_MODEL_TAG_SUFFIX_RE =
  /^(?:latest|free|beta|extended|online|nitro|floor|exacto|thinking|preview|instruct|chat|base|code|vision|text|cloud|\d+(?:\.\d+)?[bm](?:-[a-z0-9._-]+)?|q\d[a-z0-9._-]*|fp\d+|bf\d+|f(?:16|32)|int\d+|v\d+(?:\.\d+)*|\d+)$/i;

function inferBareModelFamily(m: string): string | undefined {
  if (!m || BEDROCK_MODEL_RE.test(m)) return undefined;
  if (m.includes('claude')) return 'anthropic';
  if (m.startsWith('gpt-') || /^o[134](?:$|[-.])/.test(m) || m.includes('codex')) {
    return 'openai';
  }
  if (m.includes('gemini')) return 'google';
  if (m.includes('llama') || m.includes('muse')) return 'meta';
  return undefined;
}

function isValidDirectVendorModelSuffix(rest: string): boolean {
  if (!rest || rest.includes('/') || BEDROCK_MODEL_RE.test(rest)) return false;
  const colonIdx = rest.indexOf(':');
  if (colonIdx !== -1) {
    const colonPrefix = rest.slice(0, colonIdx);
    const colonSuffix = rest.slice(colonIdx + 1);
    if (
      !colonPrefix
      || !colonSuffix
      || colonPrefix === 'hf'
      || Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, colonPrefix)
      || COLON_NON_DIRECT_PROVIDERS.has(colonPrefix)
      || !BARE_MODEL_TAG_SUFFIX_RE.test(colonSuffix)
    ) {
      return false;
    }
  }
  return true;
}

export function inferProviderFamily(model?: string): string | undefined {
  if (!model) return undefined;
  const m = model.trim().toLowerCase();
  if (!m) return undefined;
  const slashIdx = m.indexOf('/');
  if (slashIdx > 0) {
    const prefix = m.slice(0, slashIdx);
    const rest = m.slice(slashIdx + 1);
    if (!Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, prefix)) return undefined;
    const prefixFamily = DIRECT_VENDOR_PREFIX_FAMILY[prefix]!;
    if (!isValidDirectVendorModelSuffix(rest)) return undefined;
    const suffixFamily = inferBareModelFamily(rest);
    if (suffixFamily && suffixFamily !== prefixFamily) return undefined;
    return prefixFamily;
  }
  const colonMatch = COLON_PROVIDER_PREFIX_RE.exec(m);
  if (colonMatch) {
    const prefix = colonMatch[1]!;
    const suffix = colonMatch[2]!;
    if (prefix === 'hf') return undefined;
    // Treat `<provider>:<model>` as an explicit provider prefix unless the suffix is a bare model tag (`:latest`, `:1.5b`, `:q4_k_m`, `:0`)
    if (Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, prefix) && !BARE_MODEL_TAG_SUFFIX_RE.test(suffix)) {
      const prefixFamily = DIRECT_VENDOR_PREFIX_FAMILY[prefix]!;
      if (!isValidDirectVendorModelSuffix(suffix)) return undefined;
      const suffixFamily = inferBareModelFamily(suffix);
      if (suffixFamily && suffixFamily !== prefixFamily) return undefined;
      return prefixFamily;
    }
    if (
      !BEDROCK_MODEL_RE.test(m)
      && (
        (COLON_NON_DIRECT_PROVIDERS.has(prefix) && !BARE_MODEL_TAG_SUFFIX_RE.test(suffix))
        || suffix.includes('/')
        || MODEL_FAMILY_TOKEN_RE.test(suffix)
        || !BARE_MODEL_TAG_SUFFIX_RE.test(suffix)
      )
    ) {
      return undefined;
    }
  }
  return inferBareModelFamily(m);
}

const DRIVER_ALLOWED_FAMILIES: Readonly<Partial<Record<DriverId, readonly string[]>>> = {
  'claude-code': ['anthropic'],
  codex: ['openai'],
  antigravity: ['google'],
  muse: ['meta'],
};

export function assertDriverModelCompatible(driverId: DriverId, model?: string): void {
  const allowed = Object.hasOwn(DRIVER_ALLOWED_FAMILIES, driverId)
    ? DRIVER_ALLOWED_FAMILIES[driverId]
    : undefined;
  if (!allowed || !model) return;
  const family = inferProviderFamily(model);
  if (!family || !allowed.includes(family)) {
    throw new Error(
      `Refused to route "${model}" (${family ?? 'unknown'}) through driver "${driverId}" (allowed: ${allowed.join(', ')}). Use GoodVibes Native or the matching CLI harness.`,
    );
  }
}

const UNSAFE_PROVIDER_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor']);
const VALID_PROVIDER_KEY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PROVIDER_KEY_ALIASES: Readonly<Record<string, string>> = {
  'openai-codex': 'openai',
};

/**
 * Validate and canonicalize a provider key against a target `DriverId`, blocking unsafe
 * prototype keys, malformed provider names, and single-vendor driver mismatches.
 * Returns the canonical normalized provider key.
 */
export function assertProviderDriverCompatible(provider: string, driverId: DriverId): string {
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (!normalized) {
    throw new Error('Provider name must be a non-empty string.');
  }
  if (UNSAFE_PROVIDER_KEYS.has(normalized)) {
    throw new Error(`Refused unsafe provider key "${normalized}".`);
  }
  if (!VALID_PROVIDER_KEY_RE.test(normalized)) {
    throw new Error(`Invalid provider name "${provider}": must match [a-z0-9][a-z0-9._-]{0,63}.`);
  }
  const canonical = Object.hasOwn(PROVIDER_KEY_ALIASES, normalized)
    ? PROVIDER_KEY_ALIASES[normalized]!
    : normalized;
  const allowed = Object.hasOwn(DRIVER_ALLOWED_FAMILIES, driverId)
    ? DRIVER_ALLOWED_FAMILIES[driverId]
    : undefined;
  if (allowed) {
    const family = Object.hasOwn(DIRECT_VENDOR_PREFIX_FAMILY, canonical)
      ? DIRECT_VENDOR_PREFIX_FAMILY[canonical]
      : undefined;
    if (!family || !allowed.includes(family)) {
      throw new Error(
        `Refused to map provider "${canonical}" to driver "${driverId}" (allowed: ${allowed.join(', ')}). Use GoodVibes Native or the matching CLI harness.`,
      );
    }
  }
  return canonical;
}

export class DriverRegistry {
  private readonly drivers = new Map<DriverId, AgentDriver>();

  register(driver: AgentDriver): void {
    this.drivers.set(driver.id, driver);
  }

  get(id: DriverId): AgentDriver | undefined {
    return this.drivers.get(id);
  }

  list(): AgentDriver[] {
    return [...this.drivers.values()];
  }

  async probeAll(): Promise<DriverStatusRecord[]> {
    return Promise.all(this.list().map((d) => d.probeStatus()));
  }

  /**
   * Resolve the driver for a session: explicit session driver wins; otherwise
   * check per-provider concurrent harness map; unmapped providers ALWAYS fall
   * back to GoodVibes Native (`defaultDriver`, defaulting to `'native'`).
   */
  resolveForTurn(input: {
    readonly sessionDriverId?: DriverId | undefined;
    readonly model?: string | undefined;
    readonly defaultDriver?: DriverId | undefined;
    readonly providerDrivers?: Readonly<Record<string, DriverId>> | undefined;
  }): AgentDriver {
    const family = inferProviderFamily(input.model);
    const hasExplicitOverride = input.sessionDriverId !== undefined && input.sessionDriverId !== 'native';
    const mappedDriver = family && input.providerDrivers && Object.hasOwn(input.providerDrivers, family)
      ? input.providerDrivers[family]
      : undefined;
    let chosenId: DriverId = hasExplicitOverride
      ? input.sessionDriverId!
      : mappedDriver ?? (input.sessionDriverId ?? input.defaultDriver ?? 'native');
    assertDriverModelCompatible(chosenId, input.model);
    const driver = this.drivers.get(chosenId) ?? this.drivers.get('native');
    if (!driver) {
      throw new Error(`No AgentDriver registered for "${chosenId}"`);
    }
    return driver;
  }
}

/**
 * Strip ambient API keys, proxy base URLs, and nested session markers before
 * spawning external subscription CLI harnesses so they use the user's own login cleanly.
 * (Implemented case-insensitively in `./env.ts` and re-exported above.)
 */

/** Line-buffered NDJSON reader with bounded line ceiling for stdio CLI harnesses. */
export class NdjsonLineBuffer {
  private buf = '';
  private readonly maxLineBytes: number;

  constructor(maxLineBytes = 4 * 1024 * 1024) {
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: string): string[] {
    this.buf += chunk;
    const lines: string[] = [];
    let start = 0;
    while (true) {
      const idx = this.buf.indexOf('\n', start);
      if (idx === -1) {
        if (this.buf.length - start > this.maxLineBytes) {
          this.buf = '';
          throw new Error(`NDJSON line exceeded ${this.maxLineBytes} bytes`);
        }
        break;
      }
      if (idx - start > this.maxLineBytes) {
        this.buf = '';
        throw new Error(`NDJSON line exceeded ${this.maxLineBytes} bytes`);
      }
      const end = idx > start && this.buf.charCodeAt(idx - 1) === 13 ? idx - 1 : idx;
      if (end > start) {
        lines.push(this.buf.slice(start, end));
      }
      start = idx + 1;
    }
    this.buf = start === 0 ? this.buf : this.buf.slice(start);
    return lines;
  }

  flush(): string[] {
    if (this.buf.length > this.maxLineBytes) {
      this.buf = '';
      throw new Error(`NDJSON line exceeded ${this.maxLineBytes} bytes`);
    }
    const rem = this.buf.trim();
    this.buf = '';
    return rem.length > 0 ? [rem] : [];
  }
}

/** Bounded ring buffer capturing the last `maxBytes` of redacted child stderr for actionable CLI failure diagnostics. */
export interface StderrRingBuffer {
  append(text: string): void;
  tail(): string;
}

export function createStderrRingBuffer(maxBytes = 2048): StderrRingBuffer {
  let buf = '';
  return {
    append(text: string): void {
      if (!text) return;
      buf += text;
      if (buf.length > maxBytes) {
        buf = buf.slice(buf.length - maxBytes);
      }
    },
    tail(): string {
      return redactLocalText(buf.trim());
    },
  };
}

/**
 * Format mid-thread handoff context (`systemPrompt` + prior `history`) for external CLI harnesses
 * that do not accept structured message arrays on session creation.
 */
export function formatHandoffPrefix(
  sessionOpts: Pick<DriverSessionOptions, 'systemPrompt' | 'history'>,
  maxChars = 16_000,
): string {
  const sections: string[] = [];
  if (sessionOpts.systemPrompt?.trim()) {
    sections.push(`<system_context>\n${sessionOpts.systemPrompt.trim().slice(0, 6000)}\n</system_context>`);
  }
  const hist = sessionOpts.history ?? [];
  if (hist.length > 0) {
    const recent = hist.slice(-16).map((m) => `${m.role.toUpperCase()}: ${m.content.slice(0, 1200)}`).join('\n\n');
    sections.push(`<prior_conversation_handoff>\n${recent.slice(-Math.max(2000, maxChars - 6000))}\n</prior_conversation_handoff>`);
  }
  return sections.length > 0 ? `${sections.join('\n\n')}\n\n` : '';
}

export const MAX_DRIVER_ERROR_CHARS = 512;

/**
 * Normalize and validate multi-repo `additionalWorkspaceRoots` against `cwd`:
 * trims, rejects NUL bytes and leading-dash flag-injection strings, resolves against `cwd`,
 * and deduplicates against `cwd` and repeated entries.
 */
export function normalizeAdditionalWorkspaceRoots(
  cwd: string,
  additionalWorkspaceRoots?: readonly string[] | undefined,
): string[] {
  if (!additionalWorkspaceRoots || additionalWorkspaceRoots.length === 0) return [];
  const primary = resolve(cwd);
  const seen = new Set<string>([primary]);
  const out: string[] = [];
  for (const raw of additionalWorkspaceRoots) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) continue;
    if (trimmed.includes('\0')) {
      throw new Error('Invalid additionalWorkspaceRoot: NUL byte not permitted');
    }
    if (trimmed.startsWith('-')) {
      throw new Error(`Invalid additionalWorkspaceRoot "${trimmed}": path must not start with "-"`);
    }
    const normalized = resolve(primary, trimmed);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function joinRawBindPath(baseDir: string, rawPath: string): string {
  if (!rawPath) return baseDir;
  if (isAbsolute(rawPath)) return rawPath;
  if (baseDir.endsWith('/') || (process.platform === 'win32' && baseDir.endsWith('\\'))) {
    return `${baseDir}${rawPath}`;
  }
  return `${baseDir}${sep}${rawPath}`;
}

function canonicalizeBindRootBestEffort(rawPath: string, baseDir?: string): string {
  const abs = baseDir ? resolve(baseDir, rawPath) : resolve(rawPath);
  const uncollapsed = isAbsolute(rawPath)
    ? rawPath
    : (baseDir ? joinRawBindPath(resolve(baseDir), rawPath) : abs);
  try {
    return resolvePathThroughSymlinks(uncollapsed);
  } catch {
    return abs;
  }
}

function normalizeBindCompare(p: string): string {
  const norm = p.length > 1 ? p.replace(/[\\/]+$/, '') : p;
  const fwd = norm.replaceAll('\\', '/');
  return process.platform === 'darwin' || process.platform === 'win32' ? fwd.toLowerCase() : fwd;
}

function isBindPathAtOrInside(rootPath: string, candidatePath: string): boolean {
  const normRoot = normalizeBindCompare(rootPath);
  const normCand = normalizeBindCompare(candidatePath);
  if (normCand === normRoot) return true;
  const prefix = normRoot === '/' || normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  return normCand.startsWith(prefix);
}

/**
 * Return `true` when `candidatePath` equals or lies inside any entry of `roots`,
 * comparing both lexical resolved paths and symlink/nearest-ancestor canonicalized paths
 * (resolving relative paths against `baseDir` when provided).
 */
export function isPathWithinAnyBindRoot(
  candidatePath: string,
  roots: readonly string[] | undefined,
  baseDir?: string,
): boolean {
  if (!roots || roots.length === 0) return false;
  const trimmedCandidate = candidatePath.trim();
  if (!trimmedCandidate) return false;
  const candAbs = baseDir ? resolve(baseDir, trimmedCandidate) : resolve(trimmedCandidate);
  const candCanon = canonicalizeBindRootBestEffort(trimmedCandidate, baseDir);
  for (const rawRoot of roots) {
    const trimmedRoot = typeof rawRoot === 'string' ? rawRoot.trim() : '';
    if (!trimmedRoot) continue;
    const rootAbs = baseDir ? resolve(baseDir, trimmedRoot) : resolve(trimmedRoot);
    const rootCanon = canonicalizeBindRootBestEffort(trimmedRoot, baseDir);
    if (
      isBindPathAtOrInside(rootCanon, candCanon)
      || isBindPathAtOrInside(rootAbs, candAbs)
      || isBindPathAtOrInside(rootCanon, candAbs)
      || isBindPathAtOrInside(rootAbs, candCanon)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Partition attached workspace roots into writable (`rwRoots`) vs read-only (`roRoots`)
 * sandbox binds for external CLI/ACP harnesses. Fail-closed:
 * - Rejects NUL bytes and leading-dash flag-injection paths across both lists.
 * - If `isReadOnlySession` is true (`plan` mode or non-owner turn), primary `cwd` is marked
 *   `primaryReadOnly: true` (and included in `roRoots`) and ALL attached roots go to `roRoots`.
 * - Any root equal to or nested inside any entry in `readOnlyWorkspaceRoots` goes to `roRoots` ONLY
 *   (never `rwRoots`), even if also present in `additionalWorkspaceRoots`.
 */
export function partitionWorkspaceBinds(
  cwd: string,
  additionalWorkspaceRoots?: readonly string[] | undefined,
  readOnlyWorkspaceRoots?: readonly string[] | undefined,
  isReadOnlySession = false,
): {
  readonly allAdditionalRoots: string[];
  readonly rwRoots: string[];
  readonly roRoots: string[];
  readonly primaryReadOnly: boolean;
} {
  const primary = resolve(cwd);
  const primaryCanon = canonicalizeBindRootBestEffort(cwd);
  const validateRoot = (raw: string, label: string): { readonly trimmed: string; readonly abs: string } | null => {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) return null;
    if (trimmed.includes('\0')) {
      throw new Error(`Invalid ${label}: NUL byte not permitted`);
    }
    if (trimmed.startsWith('-')) {
      throw new Error(`Invalid ${label} "${trimmed}": path must not start with "-"`);
    }
    return { trimmed, abs: resolve(primary, trimmed) };
  };

  const roList: Array<{ readonly abs: string; readonly canon: string }> = [];
  const seenRoKeys = new Set<string>();
  for (const rawRo of readOnlyWorkspaceRoots ?? []) {
    const validated = validateRoot(rawRo, 'readOnlyWorkspaceRoot');
    if (!validated) continue;
    const canon = canonicalizeBindRootBestEffort(validated.trimmed, primary);
    const key = normalizeBindCompare(canon);
    if (!seenRoKeys.has(key)) {
      seenRoKeys.add(key);
      roList.push({ abs: validated.abs, canon });
    }
  }

  const isInsideRo = (abs: string, canon: string): boolean =>
    roList.some(
      (ro) =>
        isBindPathAtOrInside(ro.canon, canon)
        || isBindPathAtOrInside(ro.abs, abs)
        || isBindPathAtOrInside(ro.canon, abs)
        || isBindPathAtOrInside(ro.abs, canon),
    );

  const primaryReadOnly = isReadOnlySession || isInsideRo(primary, primaryCanon);
  const primaryKey = normalizeBindCompare(primaryCanon);
  const seenAdditional = new Set<string>([primaryKey]);
  const allAdditionalRoots: string[] = [];
  const rwRoots: string[] = [];
  const roRoots: string[] = primaryReadOnly ? [primary] : [];

  for (const rawAdd of additionalWorkspaceRoots ?? []) {
    const validated = validateRoot(rawAdd, 'additionalWorkspaceRoot');
    if (!validated) continue;
    const canon = canonicalizeBindRootBestEffort(validated.trimmed, primary);
    const key = normalizeBindCompare(canon);
    if (seenAdditional.has(key)) continue;
    seenAdditional.add(key);
    allAdditionalRoots.push(validated.abs);
    if (isReadOnlySession || isInsideRo(validated.abs, canon)) {
      roRoots.push(validated.abs);
    } else {
      rwRoots.push(validated.abs);
    }
  }

  for (const ro of roList) {
    const key = normalizeBindCompare(ro.canon);
    if (seenAdditional.has(key)) continue;
    seenAdditional.add(key);
    allAdditionalRoots.push(ro.abs);
    roRoots.push(ro.abs);
  }

  return { allAdditionalRoots, rwRoots, roRoots, primaryReadOnly };
}

/** Redact local secrets and bound length on driver CLI / RPC / auth error messages before surfacing. */
export function sanitizeDriverErrorText(raw: unknown, maxChars = MAX_DRIVER_ERROR_CHARS): string {
  const str = raw instanceof Error ? raw.message : String(raw ?? '');
  const redacted = redactLocalText(str).trim();
  const limit = Math.max(16, maxChars);
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit - 3)}...`;
}

/** Drain a child stderr/stdout stream quietly (optionally capturing a bounded tail into `ringBuffer`) so OS pipe buffers never deadlock. Cancels the reader immediately when `signal` aborts so inherited pipe FDs never leak locks/closures. */
export async function drainStream(
  stream?: ReadableStream<Uint8Array>,
  ringBuffer?: StderrRingBuffer,
  signal?: AbortSignal,
): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = ringBuffer ? new TextDecoder() : null;
  let cancelPromise: Promise<void> | null = null;
  const cancelOnce = (): Promise<void> => {
    if (!cancelPromise) {
      cancelPromise = reader.cancel().catch(() => {});
    }
    return cancelPromise;
  };
  const onAbort = (): void => {
    void cancelOnce();
  };
  if (signal) {
    if (signal.aborted) {
      await cancelOnce();
      reader.releaseLock();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && ringBuffer && decoder) {
        ringBuffer.append(decoder.decode(value, { stream: true }));
      }
    }
  } catch {
    // stream closed on kill or cancelled on abort
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    await cancelOnce();
    reader.releaseLock();
  }
}
