import type { AttachmentRecord, DriverId, DriverStatusRecord, PermissionMode, ReasoningEffort, RiskClass, ToolActivitySummary } from '@goodvibes/contracts';
import type { TurnInputParty } from '@goodvibes/policy-jev';
import type { SpawnSandboxPolicy } from '@goodvibes/sandbox';
import { redactLocalText } from '@goodvibes/redaction';
export { redactLocalText };

export {
  AMBIENT_API_KEY_STRIP_KEYS,
  buildAcpHarnessEnv,
  buildClaudeHarnessEnv,
  buildCodexHarnessEnv,
  buildConciseHarnessAppendPrompt,
  buildMuseHarnessEnv,
  buildOpenCodeHarnessEnv,
  CLAUDE_SUBSCRIPTION_STRIP_KEYS,
  isRateLimitOrQuotaError,
  MAX_HARNESS_APPEND_PROMPT_CHARS,
  NESTED_HOST_SESSION_ENV_KEYS,
  resolveHarnessSandboxBinds,
  sanitizeSubscriptionCliEnv,
} from './env.ts';
export {
  ANTIGRAVITY_HARNESS_PAUSED,
  discoverHostedHarnesses,
  getKnownBinarySearchDirs,
  isAntigravityBinaryPath,
  isHarnessPaused,
  KNOWN_ACP_CANDIDATES,
  resolveHarnessBinary,
  type DiscoveredHarness,
} from './discovery.ts';
export {
  createHarnessApprovalRouter,
  detectUnverifiableCommand,
  evaluateHostedHarnessPolicyDeny,
  type CreateHarnessApprovalRouterOptions,
  type HarnessApprovalDecision,
  type HarnessApprovalInput,
  type HarnessApprovalKind,
  type HarnessApprovalMode,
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
}

export interface DriverApprovalOutcome {
  readonly approved: boolean;
  readonly scope?: 'once' | 'session' | 'workspace' | 'always' | undefined;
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
  readonly onToolResult: (
    callId: string,
    status: 'done' | 'error' | 'cancelled',
    detail?: string,
    error?: string,
  ) => void;
  readonly onApproval: (req: DriverApprovalRequest) => Promise<boolean>;
  readonly onApprovalDetailed?: ((req: DriverApprovalRequest) => Promise<DriverApprovalOutcome>) | undefined;
  readonly onUsage?: ((usage: DriverTurnUsage) => void) | undefined;
  readonly onUsageLimitsUpdate?: ((limits: DriverUsageLimits) => void) | undefined;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
}

export interface DriverTurnResult {
  readonly content: string;
  readonly cancelled: boolean;
  readonly usage?: DriverTurnUsage | undefined;
}

export interface DriverMcpServerSpec {
  readonly id: string;
  readonly command?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly env?: Record<string, string> | undefined;
}

export interface DriverSessionOptions {
  readonly sessionId: string;
  readonly cwd: string;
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
  rollback?(turns: number): Promise<boolean>;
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
  probeUsage?(options?: { readonly profileId?: string | undefined }): Promise<DriverUsageLimits>;
  probeModels?(options?: { readonly profileId?: string | undefined }): Promise<readonly DriverModelInfo[]>;
  authStatus?(options?: { readonly profileId?: string | undefined }): Promise<DriverAuthStatus>;
  startAuthLogin?(options?: { readonly method?: string | undefined; readonly profileId?: string | undefined; readonly remote?: boolean | undefined }): Promise<DriverAuthFlowSnapshot>;
  getAuthFlow?(flowId: string): DriverAuthFlowSnapshot | undefined;
  submitAuthCode?(flowId: string, code: string): Promise<DriverAuthFlowSnapshot>;
  cancelAuthLogin?(flowId: string): Promise<boolean>;
  logoutAuth?(options?: { readonly profileId?: string | undefined }): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }>;
  dispose?(): void;
  startSession(options: DriverSessionOptions): Promise<DriverSession>;
}

/**
 * Provider-family compatibility matrix to protect user subscriptions from bans
 * (never route a Claude model through Codex, or a Gemini model through Claude Code).
 */
export function inferProviderFamily(model?: string): string | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  if (m.startsWith('anthropic/') || m.includes('claude')) return 'anthropic';
  if (m.startsWith('openai/') || m.startsWith('gpt-') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4') || m.includes('codex')) {
    return 'openai';
  }
  if (m.startsWith('google/') || m.includes('gemini')) return 'google';
  if (m.startsWith('meta/') || m.includes('llama') || m.includes('muse')) return 'meta';
  return undefined;
}

const DRIVER_ALLOWED_FAMILIES: Readonly<Partial<Record<DriverId, readonly string[]>>> = {
  'claude-code': ['anthropic'],
  codex: ['openai'],
  antigravity: ['google'],
  muse: ['meta'],
};

export function assertDriverModelCompatible(driverId: DriverId, model?: string): void {
  const allowed = DRIVER_ALLOWED_FAMILIES[driverId];
  if (!allowed || !model) return;
  const family = inferProviderFamily(model);
  if (!family || !allowed.includes(family)) {
    throw new Error(
      `Refused to route "${model}" (${family ?? 'unknown'}) through driver "${driverId}" (allowed: ${allowed.join(', ')}). Use GoodVibes Native or the matching CLI harness.`,
    );
  }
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
    let chosenId: DriverId = hasExplicitOverride
      ? input.sessionDriverId!
      : (family && input.providerDrivers?.[family])
        ? input.providerDrivers[family]!
        : (input.sessionDriverId ?? input.defaultDriver ?? 'native');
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
    if (this.buf.length > this.maxLineBytes && !this.buf.includes('\n')) {
      this.buf = '';
      throw new Error(`NDJSON line exceeded ${this.maxLineBytes} bytes`);
    }
    const lines: string[] = [];
    while (true) {
      const idx = this.buf.indexOf('\n');
      if (idx === -1) break;
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      if (line.length > 0) lines.push(line);
    }
    return lines;
  }

  flush(): string[] {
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

/** Drain a child stderr/stdout stream quietly (optionally capturing a bounded tail into `ringBuffer`) so OS pipe buffers never deadlock. */
export async function drainStream(stream?: ReadableStream<Uint8Array>, ringBuffer?: StderrRingBuffer): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = ringBuffer ? new TextDecoder() : null;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && ringBuffer && decoder) {
        ringBuffer.append(decoder.decode(value, { stream: true }));
      }
    }
  } catch {
    // stream closed on kill
  } finally {
    reader.releaseLock();
  }
}
