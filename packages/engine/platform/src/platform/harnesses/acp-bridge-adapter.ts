/**
 * Unified ACP stdio bridge adapter for Antigravity (`agy acp`), OpenCode
 * (`opencode acp`), `claude-code-acp`, and other ACP-compatible CLI harnesses.
 *
 * Speaks official ACP NDJSON JSON-RPC directly over stdio:
 * - `initialize` with honest `clientInfo: { name: 'GoodVibes', version: VERSION }`
 * - `session/new` with workspace `cwd`, attached MCP servers, and Antigravity
 *   append-only system prompt `_meta` when supported
 * - `session/prompt` / `session/cancel`
 * - `session/update` notifications (`agent_message_chunk`, `tool_call`, `tool_call_update`)
 * - `session/request_permission` server requests bridged to GoodVibes's unified
 *   `HostedHarnessApprovalHandler` (interactive TUI/Agent OR autonomous Fleet).
 */
import { randomUUID } from 'node:crypto';
import {
  MAX_ACP_NDJSON_LINE_CHARS,
  messageChunkText,
  permissionOutcomeFor,
  stopAcpChild,
  wellFormedPermissionOptions,
  type AcpPermissionOptionLike,
} from '../acp/protocol.js';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { drainStderrTail } from '../utils/stderr-tail.js';
import { VERSION } from '../version.js';
import { ANTIGRAVITY_ACP_APP_DATA_DIR } from './antigravity-profile.js';
import {
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeHarnessEnvironment,
} from './env.js';
import {
  HostedHarnessPausedError,
  isAntigravityBinaryPath,
  isAntigravityGeminiModel,
  isHarnessPaused,
  normalizeAntigravityModelSlug,
} from './routing.js';

export { isAntigravityGeminiModel, normalizeAntigravityModelSlug };
import {
  DEFAULT_AUTONOMOUS_MAX_TURNS,
  DEFAULT_INTERACTIVE_MAX_TURNS,
  type DiscoveredHostedHarness,
  type HostedHarnessApprovalDecision,
  type HostedHarnessApprovalHandler,
  type HostedHarnessApprovalKind,
  type HostedHarnessApprovalRequest,
  type HostedHarnessErrorStage,
  type HostedHarnessEvent,
  type HostedHarnessId,
  type HostedHarnessMcpServerSpec,
  type HostedHarnessSession,
  type HostedHarnessSessionSnapshot,
  type HostedHarnessSessionState,
  type HostedHarnessStartOptions,
  type HostedHarnessTurnResult,
} from './types.js';

export type AcpBridgeSpawnFn = (
  cmd: string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => ReturnType<typeof Bun.spawn> | ContainedProcess;

export interface AcpBridgeAdapterDeps {
  readonly spawn?: AcpBridgeSpawnFn | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
/**
 * Antigravity's one-file `agy` binary unpacks ~1 GB on cold launch before
 * answering ACP `initialize` (T3 uses 90s, Infinitary uses 120s).
 */
export const ANTIGRAVITY_HANDSHAKE_TIMEOUT_MS = 90_000;
/** Minimum `agy` version offering open ACP model access and cancel/resume fixes. */
export const MIN_ANTIGRAVITY_ACP_VERSION = [1, 5, 1] as const;
const PROGRESS_TAIL_CHARS = 400;
const OUTPUT_CAP_CHARS = 64_000;
const ANTIGRAVITY_TOOL_CUT_RE = /tool\s+["'`]?([^\s"'`]+)["'`]?\s+is not enabled for server\s+["'`]?([^\s"'`]+)["'`]?/i;

class AcpRpcError extends Error {
  readonly code?: number | undefined;
  constructor(message: string, code?: number) {
    super(message);
    this.name = 'AcpRpcError';
    this.code = code;
  }
}

interface PendingRpcRequest {
  readonly method: string;
  readonly resolve: (result: unknown, seqAtResponse: number) => void;
  readonly reject: (error: Error) => void;
}

interface TrackedRpcResponse {
  readonly result: unknown;
  readonly seqBefore: number;
  readonly seqAtResponse: number;
}

interface ParsedAcpModelConfig {
  readonly hasModelConfigOption: boolean;
  readonly hasModelsObject: boolean;
  readonly modelConfigId: string;
  readonly currentModel: string | undefined;
  readonly offeredModels: readonly string[];
  readonly thoughtLevelConfigId: string | undefined;
  readonly thoughtLevelOptions: readonly string[];
}

export function parseAntigravityCliVersion(version: string | undefined): readonly [number, number, number] | undefined {
  if (!version) return undefined;
  const match = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isAntigravityVersionSupported(version: string | undefined): boolean {
  const parsed = parseAntigravityCliVersion(version);
  if (!parsed) return true;
  for (let i = 0; i < 3; i += 1) {
    const diff = (parsed[i] ?? 0) - (MIN_ANTIGRAVITY_ACP_VERSION[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
}

function isExplicitDefaultModelRef(model: string | undefined): boolean {
  const trimmed = model?.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (lower === 'default') return true;
  const colon = lower.indexOf(':');
  if (colon > 0 && colon < lower.length - 1) {
    const prefix = lower.slice(0, colon).trim();
    const bare = lower.slice(colon + 1).trim();
    if (
      bare === 'default'
      && (
        prefix === 'google'
        || prefix === 'gemini'
        || prefix === 'google-gemini'
        || prefix === 'google-ai'
        || prefix === 'antigravity'
      )
    ) {
      return true;
    }
  }
  return false;
}

function isAnyDefaultModelRef(model: string | undefined): boolean {
  const trimmed = model?.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (lower === 'default') return true;
  const colon = lower.indexOf(':');
  return colon > 0 && lower.slice(colon + 1).trim() === 'default';
}

function mergeParsedAcpModelConfig(
  previous: ParsedAcpModelConfig,
  next: ParsedAcpModelConfig,
): ParsedAcpModelConfig {
  return {
    ...next,
    ...(next.thoughtLevelConfigId === undefined && previous.thoughtLevelConfigId !== undefined
      ? {
          thoughtLevelConfigId: previous.thoughtLevelConfigId,
          thoughtLevelOptions: previous.thoughtLevelOptions,
        }
      : {}),
  };
}

function resolveOfferedModelValue(
  offeredModels: readonly string[],
  targetSlug: string,
): string | undefined {
  const exact = offeredModels.find((candidate) => candidate === targetSlug);
  if (exact) return exact;
  const normalizedTarget = (normalizeAntigravityModelSlug(targetSlug) ?? targetSlug).toLowerCase();
  return offeredModels.find((candidate) => {
    const normalizedCandidate = (normalizeAntigravityModelSlug(candidate) ?? candidate).toLowerCase();
    return normalizedCandidate === normalizedTarget;
  });
}

function modelsMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  if (actual === expected) return true;
  const a = (normalizeAntigravityModelSlug(actual) ?? actual).toLowerCase();
  const b = (normalizeAntigravityModelSlug(expected) ?? expected).toLowerCase();
  return a === b;
}

function extractAcpPlainText(value: unknown, maxChars = 8_192): string {
  const chunks: string[] = [];
  let length = 0;
  const visit = (node: unknown, depth: number): void => {
    if (length >= maxChars || depth > 5 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      const remaining = maxChars - length;
      const slice = node.length <= remaining ? node : node.slice(0, remaining);
      if (slice) {
        chunks.push(slice);
        length += slice.length;
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item, depth + 1);
        if (length >= maxChars) break;
      }
      return;
    }
    const rec = asRecord(node);
    if (!rec) return;
    for (const key of ['text', 'message', 'error', 'content', 'output', 'result']) {
      if (key in rec) {
        visit(rec[key], depth + 1);
        if (length >= maxChars) break;
      }
    }
  };
  visit(value, 0);
  return chunks.join(' ');
}

function formatAntigravityAuthError(error: unknown): Error | null {
  const code = error instanceof AcpRpcError ? error.code : undefined;
  const message = summarizeError(error);
  if (
    code === -32000
    || message.includes('SUBSCRIPTION_REQUIRED')
    || message.includes('No browser is available here')
    || /auth_required|please sign in/i.test(message)
  ) {
    return new Error(
      `Antigravity requires a valid Google account sign-in (${message}). Run "agy acp --login" in your terminal and retry.`,
    );
  }
  return null;
}

function extractSelectOptionValues(rawOptions: unknown): string[] {
  if (!Array.isArray(rawOptions)) return [];
  const out: string[] = [];
  for (const entry of rawOptions) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const value = asString(rec['value']);
    if (value) {
      out.push(value);
      continue;
    }
    const nested = rec['options'];
    if (Array.isArray(nested)) {
      for (const child of nested) {
        const childRec = asRecord(child);
        const childVal = asString(childRec?.['value']);
        if (childVal) out.push(childVal);
      }
    }
  }
  return out;
}

function parseAcpModelConfig(payload: Record<string, unknown> | null): ParsedAcpModelConfig {
  const configOptions = Array.isArray(payload?.['configOptions']) ? payload['configOptions'] : [];
  let hasModelConfigOption = false;
  let modelConfigId = 'model';
  let currentModel: string | undefined;
  let offeredModels: string[] = [];
  let thoughtLevelConfigId: string | undefined;
  let thoughtLevelOptions: string[] = [];

  for (const entry of configOptions) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const id = asString(rec['id']);
    const category = asString(rec['category']);
    const type = asString(rec['type']);
    if ((id === 'model' || category === 'model') && (type === 'select' || type === undefined)) {
      hasModelConfigOption = true;
      modelConfigId = id ?? 'model';
      currentModel = asString(rec['currentValue']) ?? currentModel;
      offeredModels = extractSelectOptionValues(rec['options']);
    }
    if ((category === 'thought_level' || id === 'thought_level') && (type === 'select' || type === undefined)) {
      thoughtLevelConfigId = id ?? 'thought_level';
      thoughtLevelOptions = extractSelectOptionValues(rec['options']);
    }
  }

  const modelsObj = asRecord(payload?.['models']);
  const hasModelsObject = modelsObj !== null;
  if (!currentModel && modelsObj) {
    currentModel = asString(modelsObj['currentModelId']);
  }
  if (offeredModels.length === 0 && modelsObj && Array.isArray(modelsObj['availableModels'])) {
    for (const item of modelsObj['availableModels']) {
      const itemRec = asRecord(item);
      const modelId = asString(itemRec?.['modelId']) ?? asString(itemRec?.['id']);
      if (modelId) offeredModels.push(modelId);
    }
  }

  return {
    hasModelConfigOption,
    hasModelsObject,
    modelConfigId,
    currentModel,
    offeredModels,
    thoughtLevelConfigId,
    thoughtLevelOptions,
  };
}

function extractModelFromUpdate(update: Record<string, unknown>): string | undefined {
  const kind = asString(update['sessionUpdate']);
  if (kind === 'current_model_update') {
    return asString(update['modelId']) ?? asString(update['currentModelId']);
  }
  if (kind === 'config_option_update') {
    const parsed = parseAcpModelConfig(update);
    return parsed.currentModel;
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function withHandshakeTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

function formatAcpMcpServers(
  mcpServers: Readonly<Record<string, HostedHarnessMcpServerSpec>> | undefined,
): Array<Record<string, unknown>> {
  if (!mcpServers) return [];
  const list: Array<Record<string, unknown>> = [];
  for (const [name, spec] of Object.entries(mcpServers)) {
    if (spec.type === 'stdio') {
      list.push({
        name,
        command: spec.command,
        args: [...(spec.args ?? [])],
        env: Object.entries(spec.env ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    } else {
      list.push({
        type: spec.type,
        name,
        url: spec.url,
        headers: Object.entries(spec.headers ?? {}).map(([k, v]) => ({ name: k, value: v })),
      });
    }
  }
  return list;
}

export class AcpBridgeHarnessSession implements HostedHarnessSession {
  readonly id: string;
  readonly harnessId: HostedHarnessId;
  readonly transport = 'acp' as const;

  private state: HostedHarnessSessionState = 'starting';
  private readonly startedAt: number;
  private completedAt: number | undefined;
  private progress: string | undefined;
  private progressAt: number | undefined;
  private turnCount = 0;
  private acpSessionId: string | undefined;
  private activeModel: string | undefined;
  private currentConfig: ParsedAcpModelConfig | null = null;
  private reportedAgyVersion: readonly [number, number, number] | undefined;
  private modelUpdateSeq = 0;
  private readonly pendingApprovals = new Map<string, HostedHarnessApprovalRequest>();
  private approvalSeq = 0;
  private error: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;

  private child: ReturnType<typeof Bun.spawn> | ContainedProcess | null = null;
  private stdinSink: import('bun').FileSink | null = null;
  private stdoutReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private stderrTail: { tail(): string; cancel(): void } | null = null;
  private nextRequestId = 1;
  private readonly pendingRequests = new Map<number, PendingRpcRequest>();
  private activeTurnToken = 0;
  private activeTurnOutput: string | null = null;
  private activeTurnOutputTruncated = false;
  private turnAbort: AbortController | null = null;
  private turnAbortCleanup: (() => void) | null = null;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(event: HostedHarnessEvent) => void>();
  private readonly now: () => number;
  private readonly maxTurns: number;
  private readonly approvalHandler: HostedHarnessApprovalHandler;

  constructor(
    private readonly harness: DiscoveredHostedHarness,
    private readonly options: HostedHarnessStartOptions,
    private readonly deps: AcpBridgeAdapterDeps = {},
  ) {
    this.harnessId = harness.id;
    this.id = `harness-${harness.id}-${randomUUID().slice(0, 10)}`;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    const approvalMode = options.approvalMode ?? 'interactive';
    this.maxTurns = Math.max(
      1,
      options.maxTurns ?? (approvalMode === 'autonomous' ? DEFAULT_AUTONOMOUS_MAX_TURNS : DEFAULT_INTERACTIVE_MAX_TURNS),
    );
    this.approvalHandler = options.approvalHandler ?? (async () => ({
      approved: false,
      reason: `No approval handler configured for ${harness.title} ACP harness session.`,
    }));
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  async initialize(): Promise<void> {
    if (isHarnessPaused(this.harnessId) || isAntigravityBinaryPath(this.harness.binaryPath)) {
      const err = new HostedHarnessPausedError('antigravity');
      this.failSession('setup', err.message);
      throw err;
    }

    const timeoutMs = this.deps.handshakeTimeoutMs
      ?? (this.harnessId === 'antigravity' ? ANTIGRAVITY_HANDSHAKE_TIMEOUT_MS : DEFAULT_HANDSHAKE_TIMEOUT_MS);

    // Pre-spawn Gemini-only & non-Orchestrator guard for Antigravity.
    const requestedAntigravityModel = this.harnessId === 'antigravity'
      ? normalizeAntigravityModelSlug(this.options.model)
      : undefined;
    if (this.harnessId === 'antigravity' && !isExplicitDefaultModelRef(this.options.model)) {
      if (!this.options.model || !requestedAntigravityModel || !isAntigravityGeminiModel(this.options.model)) {
        const msg = `Antigravity only supports Gemini models (excluding Orchestrator models); refusing "${this.options.model}".`;
        this.failSession('setup', msg);
        throw new Error(msg);
      }
    }

    const env = sanitizeHarnessEnvironment(this.harnessId, this.deps.baseEnv ?? process.env, {
      ...(this.options.claudeConfigDir !== undefined ? { claudeConfigDir: this.options.claudeConfigDir } : {}),
      ...(this.options.geminiDir !== undefined ? { geminiDir: this.options.geminiDir } : {}),
      ...(this.options.env !== undefined ? { extraEnv: this.options.env } : {}),
    });
    const spawnFn: AcpBridgeSpawnFn = this.deps.spawn ?? ((cmd, opts) =>
      spawnContained({
        argv: cmd,
        cwd: opts.cwd,
        env: opts.env,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        origin: 'project',
        sandboxPolicy: 'host',
        containment: {
          boundary: 'host-allowed',
          network: 'on',
          writable: [opts.cwd],
          reason: `Official ${this.harness.title} ACP stdio CLI harness`,
        },
      }));

    let stage: HostedHarnessErrorStage = 'spawn';
    try {
      const extraArgs: string[] = [];
      const trimmedGeminiDir = this.options.geminiDir?.trim();
      if (this.harnessId === 'antigravity' && trimmedGeminiDir && !trimmedGeminiDir.startsWith('-')) {
        extraArgs.push('--gemini-dir', trimmedGeminiDir, '--app-data-dir', ANTIGRAVITY_ACP_APP_DATA_DIR);
      }
      const cmd = [this.harness.binaryPath, ...this.harness.args, ...extraArgs];
      this.child = spawnFn(cmd, { cwd: this.options.cwd, env });
      const ownedChild = this.child;
      if (!ownedChild.stdin || !ownedChild.stdout) {
        throw new Error(`${this.harness.title} ACP stdio pipes were not available`);
      }
      this.stdinSink = ownedChild.stdin as import('bun').FileSink;
      this.stderrTail = drainStderrTail(ownedChild.stderr);
      this.startStdoutReader(ownedChild.stdout as unknown as ReadableStream<Uint8Array>);
      void ownedChild.exited.then((code) => {
        if (this.child !== ownedChild || this.lifetime.signal.aborted) return;
        const stderr = this.stderrTail?.tail();
        const message = stderr
          ? `${this.harness.title} ACP process exited (code ${code}): ${stderr}`
          : `${this.harness.title} ACP process exited unexpectedly (code ${code})`;
        this.failSession('turn', message);
      }, () => {
        if (this.child === ownedChild && !this.lifetime.signal.aborted) {
          this.failSession('turn', `${this.harness.title} ACP process exited unexpectedly`);
        }
      });

      stage = 'initialize';
      const initResult = await withHandshakeTimeout(
        this.sendRequest('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'GoodVibes', version: VERSION },
          clientCapabilities: {},
        }),
        timeoutMs,
        `${this.harness.title} ACP initialize`,
      );

      const initRec = asRecord(initResult);
      if (this.harnessId === 'antigravity') {
        const agentInfo = asRecord(initRec?.['agentInfo']);
        const reportedVersion = asString(agentInfo?.['version']);
        this.reportedAgyVersion = parseAntigravityCliVersion(reportedVersion);
        if (!isAntigravityVersionSupported(reportedVersion)) {
          throw new Error(
            `Antigravity CLI (agy) version ${reportedVersion} is too old; update to ${MIN_ANTIGRAVITY_ACP_VERSION.join('.')} or newer for open ACP model access and reliable cancel/resume.`,
          );
        }

        // Eagerly authenticate using the user's Google account subscription when advertised.
        const authMethods = Array.isArray(initRec?.['authMethods']) ? initRec['authMethods'] : [];
        const hasOauthPersonal = authMethods.some((entry) => {
          const rec = asRecord(entry);
          return asString(rec?.['id']) === 'oauth-personal';
        });
        if (hasOauthPersonal) {
          try {
            await withHandshakeTimeout(
              this.sendRequest('authenticate', { methodId: 'oauth-personal' }),
              timeoutMs,
              `${this.harness.title} ACP authenticate`,
            );
          } catch (authError) {
            throw formatAntigravityAuthError(authError) ?? authError;
          }
        }
      }

      stage = 'session';
      const mcpServerNames = this.options.mcpServers ? Object.keys(this.options.mcpServers) : undefined;
      const append = buildConciseHarnessAppendPrompt({
        cwd: this.options.cwd,
        ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
        ...(this.options.systemPromptAppend !== undefined ? { extraAppend: this.options.systemPromptAppend } : {}),
      });
      const caps = asRecord(initRec?.['agentCapabilities']);
      const capMeta = asRecord(caps?.['_meta']);
      const agyExt = asRecord(capMeta?.['antigravity']);
      const agyPromptExt = asRecord(agyExt?.['systemPrompt']);
      const supportsAgyAppend = agyPromptExt?.['append'] === true;

      let sessionTracked: TrackedRpcResponse | null = null;
      let resumed = false;
      const resumeSessionId = this.options.resumeSessionId?.trim();
      const baseSessionParams: Record<string, unknown> = {
        cwd: this.options.cwd,
        mcpServers: formatAcpMcpServers(this.options.mcpServers),
        ...(supportsAgyAppend && append
          ? { _meta: { antigravity: { systemPrompt: { append } } } }
          : {}),
      };
      if (this.harnessId === 'antigravity' && resumeSessionId) {
        try {
          sessionTracked = await withHandshakeTimeout(
            this.sendRequestTracked('session/resume', {
              ...baseSessionParams,
              sessionId: resumeSessionId,
            }),
            timeoutMs,
            `${this.harness.title} ACP session/resume`,
          );
          resumed = true;
        } catch (resumeError) {
          // Propagate auth failures and handshake timeouts instead of hanging a second 90s on session/new.
          if (formatAntigravityAuthError(resumeError)) {
            throw formatAntigravityAuthError(resumeError)!;
          }
          if (!(resumeError instanceof AcpRpcError)) {
            throw resumeError;
          }
          // Fall back cleanly to session/new when the prior session cannot be resumed.
          sessionTracked = null;
        }
      }
      if (!sessionTracked) {
        try {
          sessionTracked = await withHandshakeTimeout(
            this.sendRequestTracked('session/new', baseSessionParams),
            timeoutMs,
            `${this.harness.title} ACP session/new`,
          );
        } catch (sessionError) {
          if (this.harnessId === 'antigravity') {
            throw formatAntigravityAuthError(sessionError) ?? sessionError;
          }
          throw sessionError;
        }
      }

      const sessionRec = asRecord(sessionTracked.result);
      const sessionId = asString(sessionRec?.['sessionId']) ?? (resumed ? resumeSessionId : undefined);
      if (!sessionId) {
        throw new Error(`${this.harness.title} ACP session/new returned no sessionId`);
      }
      this.acpSessionId = sessionId;

      const parsedConfig = parseAcpModelConfig(sessionRec);
      this.currentConfig = parsedConfig;
      // Never wipe a received session/update with undefined or overwrite a newer post-response notification.
      if (parsedConfig.currentModel !== undefined && this.modelUpdateSeq === sessionTracked.seqAtResponse) {
        this.activeModel = parsedConfig.currentModel;
      }
      await this.configureSessionModelAndEffort(sessionId, parsedConfig, requestedAntigravityModel, timeoutMs);

      if (this.state !== 'starting' || this.lifetime.signal.aborted) {
        return;
      }
      this.state = 'idle';
      this.emit({
        type: 'session.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        threadId: sessionId,
      });
    } catch (error) {
      const message = summarizeError(error);
      this.failSession(stage, message);
      await this.drainChild();
      throw error;
    }
  }

  private async configureSessionModelAndEffort(
    sessionId: string,
    initialConfig: ParsedAcpModelConfig,
    requestedAntigravityModel: string | undefined,
    timeoutMs: number,
  ): Promise<void> {
    let latestConfig = initialConfig;
    const canSwitchModel = initialConfig.hasModelConfigOption || initialConfig.hasModelsObject;

    if (this.harnessId === 'antigravity') {
      let targetModel = requestedAntigravityModel;
      if (targetModel) {
        if (!canSwitchModel) {
          throw new Error(
            `Antigravity did not advertise a model selector, so requested Gemini model "${targetModel}" cannot be confirmed.`,
          );
        }
        if (initialConfig.offeredModels.length > 0) {
          const matchedOffered = resolveOfferedModelValue(initialConfig.offeredModels, targetModel);
          if (!matchedOffered) {
            throw new Error(
              `Antigravity does not offer model "${targetModel}" on this Google sign-in.`,
            );
          }
          targetModel = matchedOffered;
        }
      } else if (canSwitchModel && (!initialConfig.currentModel || !isAntigravityGeminiModel(initialConfig.currentModel))) {
        const firstGemini = initialConfig.offeredModels.find((candidate) => isAntigravityGeminiModel(candidate));
        if (!firstGemini) {
          throw new Error(
            `Antigravity opened on unconfirmed/non-Gemini model "${initialConfig.currentModel ?? 'unknown'}" and offered no Gemini models.`,
          );
        }
        targetModel = firstGemini;
      }

      if (targetModel && canSwitchModel && !modelsMatch(this.activeModel ?? initialConfig.currentModel, targetModel)) {
        if (initialConfig.hasModelConfigOption) {
          const switchTracked = await withHandshakeTimeout(
            this.sendRequestTracked('session/set_config_option', {
              sessionId,
              configId: initialConfig.modelConfigId,
              value: targetModel,
            }),
            timeoutMs,
            `${this.harness.title} ACP session/set_config_option(model)`,
          );
          const switchRec = asRecord(switchTracked.result);
          if (switchRec && (Array.isArray(switchRec['configOptions']) || switchRec['models'])) {
            latestConfig = mergeParsedAcpModelConfig(latestConfig, parseAcpModelConfig(switchRec));
            if (!modelsMatch(latestConfig.currentModel, targetModel)) {
              throw new Error(
                `Antigravity did not confirm Gemini model "${targetModel}" (active model: "${latestConfig.currentModel ?? 'unconfirmed'}").`,
              );
            }
            if (this.modelUpdateSeq === switchTracked.seqAtResponse) {
              this.activeModel = latestConfig.currentModel;
            }
          } else if (this.modelUpdateSeq === switchTracked.seqBefore) {
            this.activeModel = targetModel;
          }
        } else {
          const setTracked = await withHandshakeTimeout(
            this.sendRequestTracked('session/set_model', {
              sessionId,
              modelId: targetModel,
            }),
            timeoutMs,
            `${this.harness.title} ACP session/set_model`,
          );
          const setRec = asRecord(setTracked.result);
          if (setRec) {
            const returnedConfig = (Array.isArray(setRec['configOptions']) || setRec['models'])
              ? parseAcpModelConfig(setRec)
              : undefined;
            const reportedModel = returnedConfig?.currentModel
              ?? asString(setRec['currentModelId'])
              ?? asString(setRec['modelId']);
            if (returnedConfig) {
              latestConfig = mergeParsedAcpModelConfig(latestConfig, returnedConfig);
            }
            if (reportedModel !== undefined && !modelsMatch(reportedModel, targetModel)) {
              throw new Error(
                `Antigravity did not confirm Gemini model "${targetModel}" (active model: "${reportedModel}").`,
              );
            }
            if (reportedModel !== undefined) {
              if (this.modelUpdateSeq === setTracked.seqAtResponse) {
                this.activeModel = reportedModel;
              }
            } else if (this.modelUpdateSeq === setTracked.seqBefore) {
              this.activeModel = targetModel;
            }
          } else if (this.modelUpdateSeq === setTracked.seqBefore) {
            this.activeModel = targetModel;
          }
        }
      }
    } else if (this.options.model && !isAnyDefaultModelRef(this.options.model) && canSwitchModel) {
      const targetModel = this.options.model.trim();
      if (targetModel !== initialConfig.currentModel) {
        if (initialConfig.hasModelConfigOption) {
          const switchTracked = await withHandshakeTimeout(
            this.sendRequestTracked('session/set_config_option', {
              sessionId,
              configId: initialConfig.modelConfigId,
              value: targetModel,
            }),
            timeoutMs,
            `${this.harness.title} ACP session/set_config_option(model)`,
          );
          const switchRec = asRecord(switchTracked.result);
          if (switchRec && (Array.isArray(switchRec['configOptions']) || switchRec['models'])) {
            latestConfig = mergeParsedAcpModelConfig(latestConfig, parseAcpModelConfig(switchRec));
            if (this.modelUpdateSeq === switchTracked.seqAtResponse) {
              this.activeModel = latestConfig.currentModel ?? targetModel;
            }
          } else if (this.modelUpdateSeq === switchTracked.seqBefore) {
            this.activeModel = targetModel;
          }
        } else {
          const setTracked = await withHandshakeTimeout(
            this.sendRequestTracked('session/set_model', {
              sessionId,
              modelId: targetModel,
            }),
            timeoutMs,
            `${this.harness.title} ACP session/set_model`,
          );
          if (this.modelUpdateSeq === setTracked.seqBefore) {
            this.activeModel = targetModel;
          }
        }
      }
    }

    // Forward effort / thought_level when advertised by the ACP server.
    const requestedEffort = this.options.effort?.trim().toLowerCase();
    if (requestedEffort && latestConfig.thoughtLevelConfigId) {
      const exact = latestConfig.thoughtLevelOptions.find((opt) => opt.toLowerCase() === requestedEffort);
      if (exact) {
        const effortTracked = await withHandshakeTimeout(
          this.sendRequestTracked('session/set_config_option', {
            sessionId,
            configId: latestConfig.thoughtLevelConfigId,
            value: exact,
          }),
          timeoutMs,
          `${this.harness.title} ACP session/set_config_option(thought_level)`,
        );
        const effortRec = asRecord(effortTracked.result);
        if (effortRec && (Array.isArray(effortRec['configOptions']) || effortRec['models'])) {
          latestConfig = mergeParsedAcpModelConfig(latestConfig, parseAcpModelConfig(effortRec));
          if (latestConfig.currentModel && this.modelUpdateSeq === effortTracked.seqAtResponse) {
            this.activeModel = latestConfig.currentModel;
          }
        }
      }
    }

    // Final Gemini-only confirmation after ALL model & thought_level mutations.
    if (this.harnessId === 'antigravity') {
      if ((canSwitchModel || requestedAntigravityModel !== undefined) && (!this.activeModel || !isAntigravityGeminiModel(this.activeModel))) {
        throw new Error(
          `Antigravity active model "${this.activeModel ?? 'unconfirmed'}" is not a supported Gemini model (Orchestrator and non-Gemini models are refused).`,
        );
      }
      if (this.activeModel && !isAntigravityGeminiModel(this.activeModel)) {
        throw new Error(
          `Antigravity active model "${this.activeModel}" is not a supported Gemini model (Orchestrator and non-Gemini models are refused).`,
        );
      }
    }
    this.currentConfig = latestConfig;
  }

  private supportsMidTurnSteer(): boolean {
    if (this.harnessId !== 'antigravity') return false;
    if (!this.reportedAgyVersion) return false;
    const [major, minor] = this.reportedAgyVersion;
    return major > 1 || (major === 1 && minor >= 5);
  }

  async setModel(model: string): Promise<void> {
    if (!this.acpSessionId || !this.child || !this.isLive()) {
      throw new Error(`${this.harness.title} ACP harness session is not live.`);
    }
    const timeoutMs = this.deps.handshakeTimeoutMs
      ?? (this.harnessId === 'antigravity' ? ANTIGRAVITY_HANDSHAKE_TIMEOUT_MS : DEFAULT_HANDSHAKE_TIMEOUT_MS);
    const trimmed = model.trim();
    if (!trimmed) return;

    let targetModel = trimmed;
    if (this.harnessId === 'antigravity') {
      const normalized = normalizeAntigravityModelSlug(trimmed);
      if (!normalized || !isAntigravityGeminiModel(trimmed)) {
        throw new Error(`Antigravity only supports Gemini models (excluding Orchestrator models); refusing "${trimmed}".`);
      }
      targetModel = normalized;
      if (this.currentConfig && this.currentConfig.offeredModels.length > 0) {
        const matched = resolveOfferedModelValue(this.currentConfig.offeredModels, targetModel);
        if (!matched) {
          throw new Error(`Antigravity does not offer model "${targetModel}" on this Google sign-in.`);
        }
        targetModel = matched;
      }
    }

    const useConfigOption = this.currentConfig?.hasModelConfigOption ?? true;
    const configId = this.currentConfig?.modelConfigId ?? 'model';
    if (useConfigOption) {
      const switchTracked = await this.sendRequestTracked(
        'session/set_config_option',
        {
          sessionId: this.acpSessionId,
          configId,
          value: targetModel,
        },
        timeoutMs,
        `${this.harness.title} ACP session/set_config_option(model)`,
      );
      const switchRec = asRecord(switchTracked.result);
      if (switchRec && (Array.isArray(switchRec['configOptions']) || switchRec['models'])) {
        const parsed = parseAcpModelConfig(switchRec);
        this.currentConfig = this.currentConfig ? mergeParsedAcpModelConfig(this.currentConfig, parsed) : parsed;
        if (this.harnessId === 'antigravity' && !modelsMatch(this.currentConfig.currentModel, targetModel)) {
          throw new Error(
            `Antigravity did not confirm Gemini model "${targetModel}" (active model: "${this.currentConfig.currentModel ?? 'unconfirmed'}").`,
          );
        }
        if (this.modelUpdateSeq === switchTracked.seqAtResponse) {
          this.activeModel = this.currentConfig.currentModel ?? targetModel;
        }
      } else if (this.modelUpdateSeq === switchTracked.seqBefore) {
        this.activeModel = targetModel;
      }
    } else {
      const setTracked = await this.sendRequestTracked(
        'session/set_model',
        {
          sessionId: this.acpSessionId,
          modelId: targetModel,
        },
        timeoutMs,
        `${this.harness.title} ACP session/set_model`,
      );
      const setRec = asRecord(setTracked.result);
      if (setRec) {
        const returnedConfig = (Array.isArray(setRec['configOptions']) || setRec['models'])
          ? parseAcpModelConfig(setRec)
          : undefined;
        const reportedModel = returnedConfig?.currentModel
          ?? asString(setRec['currentModelId'])
          ?? asString(setRec['modelId']);
        if (returnedConfig) {
          this.currentConfig = this.currentConfig
            ? mergeParsedAcpModelConfig(this.currentConfig, returnedConfig)
            : returnedConfig;
        }
        if (this.harnessId === 'antigravity' && reportedModel !== undefined && (!modelsMatch(reportedModel, targetModel) || !isAntigravityGeminiModel(reportedModel))) {
          throw new Error(
            `Antigravity did not confirm Gemini model "${targetModel}" (active model: "${reportedModel}").`,
          );
        }
        if (reportedModel !== undefined) {
          if (this.modelUpdateSeq === setTracked.seqAtResponse) {
            this.activeModel = reportedModel;
          }
        } else if (this.modelUpdateSeq === setTracked.seqBefore) {
          this.activeModel = targetModel;
        }
      } else if (this.modelUpdateSeq === setTracked.seqBefore) {
        this.activeModel = targetModel;
      }
    }
  }

  snapshot(): HostedHarnessSessionSnapshot {
    const pendingApproval = this.pendingApprovals.values().next().value;
    const title = this.options.title ?? `${this.harness.title}: ${this.options.cwd}`;
    return {
      id: this.id,
      harnessId: this.harnessId,
      transport: this.transport,
      title,
      binaryPath: this.harness.binaryPath,
      cwd: this.options.cwd,
      state: this.state,
      approvalMode: this.options.approvalMode ?? 'interactive',
      startedAt: this.startedAt,
      ...(this.completedAt !== undefined ? { completedAt: this.completedAt } : {}),
      ...(this.progress !== undefined ? { progress: this.progress } : {}),
      ...(this.progressAt !== undefined ? { progressAt: this.progressAt } : {}),
      turnCount: this.turnCount,
      maxTurns: this.maxTurns,
      ...((this.activeModel ?? this.options.model) !== undefined ? { model: this.activeModel ?? this.options.model } : {}),
      ...(this.acpSessionId !== undefined ? { threadId: this.acpSessionId } : {}),
      ...(pendingApproval !== undefined ? { pendingApproval } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
    };
  }

  subscribe(listener: (event: HostedHarnessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private isLive(): boolean {
    return this.state !== 'stopped' && this.state !== 'failed';
  }

  private emit(event: HostedHarnessEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private beginTurnAbort(): void {
    this.clearTurnAbort(false);
    const controller = new AbortController();
    if (this.lifetime.signal.aborted) {
      controller.abort();
      this.turnAbort = controller;
      this.turnAbortCleanup = null;
      return;
    }
    const onLifetimeAbort = (): void => controller.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    this.turnAbort = controller;
    this.turnAbortCleanup = () => {
      this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
    };
  }

  private clearTurnAbort(abort: boolean): void {
    if (abort) {
      this.turnAbort?.abort();
    }
    this.turnAbortCleanup?.();
    this.turnAbortCleanup = null;
    this.turnAbort = null;
  }

  private failSession(stage: HostedHarnessErrorStage, message: string): void {
    if (this.state === 'stopped' || this.state === 'failed') return;
    this.state = 'failed';
    this.completedAt = this.now();
    this.error = { stage, message };
    this.pendingApprovals.clear();
    this.clearTurnAbort(true);
    this.lifetime.abort();
    const err = new Error(message);
    for (const pending of this.pendingRequests.values()) {
      pending.reject(err);
    }
    this.pendingRequests.clear();
    this.activeTurnOutput = null;
    this.activeTurnOutputTruncated = false;
    this.emit({
      type: 'session.error',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      stage,
      message,
    });
  }

  private writeJsonLine(payload: Record<string, unknown>): void {
    if (!this.stdinSink) {
      throw new Error(`${this.harness.title} ACP stdin is closed`);
    }
    this.stdinSink.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRequestTracked(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
    timeoutLabel?: string,
  ): Promise<TrackedRpcResponse> {
    const id = this.nextRequestId++;
    const seqBefore = this.modelUpdateSeq;
    return new Promise<TrackedRpcResponse>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const clearTimer = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          timer = null;
          this.pendingRequests.delete(id);
          reject(new Error(`${timeoutLabel ?? method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
      }
      this.pendingRequests.set(id, {
        method,
        resolve: (result, seqAtResponse) => {
          clearTimer();
          resolve({ result, seqBefore, seqAtResponse });
        },
        reject: (err) => {
          clearTimer();
          reject(err);
        },
      });
      try {
        this.writeJsonLine({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimer();
        this.pendingRequests.delete(id);
        reject(error instanceof Error ? error : new Error(summarizeError(error)));
      }
    });
  }

  private async sendRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const tracked = await this.sendRequestTracked(method, params);
    return tracked.result;
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeJsonLine({ jsonrpc: '2.0', method, params });
  }

  private sendResponse(id: number | string, result: unknown): void {
    this.writeJsonLine({ jsonrpc: '2.0', id, result });
  }

  private sendErrorResponse(id: number | string, code: number, message: string): void {
    this.writeJsonLine({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private startStdoutReader(stdout: ReadableStream<Uint8Array>): void {
    const reader = stdout.getReader();
    this.stdoutReader = reader;
    const decoder = new TextDecoder();
    let buffer = '';
    const failOverflow = (): void => {
      buffer = '';
      this.failSession(
        'turn',
        `${this.harness.title} ACP NDJSON message exceeded maximum line length of ${MAX_ACP_NDJSON_LINE_CHARS} characters`,
      );
      void this.drainChild().catch(() => {});
    };
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const chunkText = decoder.decode(value, { stream: true });
          let start = 0;
          let nl = chunkText.indexOf('\n');
          if (nl < 0) {
            if (buffer.length + chunkText.length > MAX_ACP_NDJSON_LINE_CHARS) {
              failOverflow();
              return;
            }
            buffer += chunkText;
            continue;
          }
          const head = chunkText.slice(0, nl);
          if (buffer.length + head.length > MAX_ACP_NDJSON_LINE_CHARS) {
            failOverflow();
            return;
          }
          const firstLine = (buffer + head).trim();
          buffer = '';
          if (firstLine) this.handleIncomingLine(firstLine);
          start = nl + 1;
          while ((nl = chunkText.indexOf('\n', start)) >= 0) {
            const seg = chunkText.slice(start, nl);
            if (seg.length > MAX_ACP_NDJSON_LINE_CHARS) {
              failOverflow();
              return;
            }
            const trimmed = seg.trim();
            if (trimmed) this.handleIncomingLine(trimmed);
            start = nl + 1;
          }
          const tail = chunkText.slice(start);
          if (tail.length > MAX_ACP_NDJSON_LINE_CHARS) {
            failOverflow();
            return;
          }
          buffer = tail;
        }
        const tailDecode = decoder.decode();
        if (buffer.length + tailDecode.length > MAX_ACP_NDJSON_LINE_CHARS) {
          failOverflow();
          return;
        }
        const remaining = (buffer + tailDecode).trim();
        if (remaining) {
          this.handleIncomingLine(remaining);
        }
      } catch {
        // Stream ended or child terminated.
      } finally {
        if (this.stdoutReader === reader) {
          this.stdoutReader = null;
        }
        try {
          reader.releaseLock();
        } catch {
          // Ignore release errors.
        }
      }
    })();
  }

  private handleIncomingLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    const method = asString(msg['method']);
    const hasId = typeof msg['id'] === 'number' || typeof msg['id'] === 'string';

    if (hasId && !method) {
      const id = typeof msg['id'] === 'number' ? msg['id'] : Number(msg['id']);
      const pending = this.pendingRequests.get(id);
      if (!pending) return;
      this.pendingRequests.delete(id);
      const errObj = asRecord(msg['error']);
      if (errObj) {
        const message = asString(errObj['message']) ?? `${this.harness.title} ACP error on ${pending.method}`;
        const code = typeof errObj['code'] === 'number' ? errObj['code'] : undefined;
        pending.reject(new AcpRpcError(message, code));
      } else {
        pending.resolve(msg['result'], this.modelUpdateSeq);
      }
      return;
    }

    if (hasId && method) {
      const id = msg['id'] as number | string;
      const params = asRecord(msg['params']) ?? {};
      void this.handleServerRequest(id, method, params);
      return;
    }

    if (method) {
      const params = asRecord(msg['params']) ?? {};
      this.handleNotification(method, params);
    }
  }

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method !== 'session/request_permission') {
      try {
        this.sendErrorResponse(id, -32601, `Unsupported ACP client method: ${method}`);
      } catch {
        // Child closed.
      }
      return;
    }

    const toolCall = asRecord(params['toolCall']);
    const rawOptions = params['options'];
    const options: readonly AcpPermissionOptionLike[] | null = wellFormedPermissionOptions(rawOptions)
      ? rawOptions as readonly AcpPermissionOptionLike[]
      : null;

    if (!toolCall || !options) {
      try {
        this.sendResponse(id, { outcome: { outcome: 'cancelled' } });
      } catch {
        // Child closed.
      }
      return;
    }

    const requestId = asString(toolCall['toolCallId']) ?? `acp-perm-${randomUUID().slice(0, 8)}`;
    const toolName = asString(toolCall['title']) ?? asString(toolCall['kind']) ?? 'acp_tool';
    const rawInput = asRecord(toolCall['rawInput']) ?? {};
    const locations = Array.isArray(toolCall['locations']) ? toolCall['locations'] : undefined;
    const rawAcpKind = asString(toolCall['kind']);
    const normalizedKind = rawAcpKind?.trim().toLowerCase();
    const acpKind = normalizedKind && normalizedKind.length > 0 ? normalizedKind : undefined;
    const input: Record<string, unknown> = {
      ...rawInput,
      ...(locations !== undefined && rawInput['locations'] === undefined ? { locations } : {}),
    };
    const approvalKind: HostedHarnessApprovalKind = acpKind === 'execute'
      ? 'command'
      : acpKind === 'edit' || acpKind === 'delete' || acpKind === 'move'
        ? 'file-change'
        : 'tool';
    const request: HostedHarnessApprovalRequest = {
      requestId,
      sessionId: this.id,
      harnessId: this.harnessId,
      kind: approvalKind,
      toolName,
      summary: `${this.harness.title}: ${toolName}`,
      input,
      cwd: this.options.cwd,
      ...(acpKind !== undefined ? { acpKind } : {}),
      ...(locations !== undefined ? { locations } : {}),
    };

    if (!this.isLive() || this.lifetime.signal.aborted || this.activeTurnOutput === null) {
      try {
        this.sendResponse(id, { outcome: { outcome: 'cancelled' } });
      } catch {
        // Child closed.
      }
      return;
    }

    const turnTokenAtRequest = this.activeTurnToken;
    const approvalKey = `${requestId}:${++this.approvalSeq}`;
    this.pendingApprovals.set(approvalKey, request);
    if (this.state === 'running') {
      this.state = 'awaiting-approval';
    }
    this.emit({
      type: 'approval.requested',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      request,
    });

    const approvalSignal = this.turnAbort?.signal ?? this.lifetime.signal;
    let decision: HostedHarnessApprovalDecision;
    try {
      decision = await this.approvalHandler(request, approvalSignal);
    } catch (error) {
      decision = { approved: false, reason: summarizeError(error) };
    } finally {
      this.pendingApprovals.delete(approvalKey);
      if (this.pendingApprovals.size === 0 && this.state === 'awaiting-approval') {
        this.state = this.activeTurnOutput !== null ? 'running' : 'idle';
      }
    }

    const staleTurn = this.activeTurnOutput === null || this.activeTurnToken !== turnTokenAtRequest;
    if (approvalSignal.aborted || !this.isLive() || staleTurn) {
      decision = { approved: false, reason: 'Turn ended or was interrupted before approval completed.' };
    }

    this.emit({
      type: 'approval.resolved',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      requestId,
      decision,
    });

    if (this.lifetime.signal.aborted) return;

    try {
      if (approvalSignal.aborted || !this.isLive() || staleTurn) {
        this.sendResponse(id, { outcome: { outcome: 'cancelled' } });
      } else {
        const response = permissionOutcomeFor(options, {
          approved: decision.approved,
          remember: decision.scope === 'session',
        });
        this.sendResponse(id, response);
      }
    } catch {
      // Child closed.
    }
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method !== 'session/update') return;
    const update = asRecord(params['update']);
    if (!update) return;

    const text = messageChunkText(update as { sessionUpdate?: unknown; content?: unknown });
    if (text) {
      if (this.activeTurnOutput !== null && !this.activeTurnOutputTruncated) {
        const room = OUTPUT_CAP_CHARS - this.activeTurnOutput.length;
        if (room <= 0) {
          this.activeTurnOutputTruncated = true;
        } else if (text.length <= room) {
          this.activeTurnOutput += text;
        } else {
          this.activeTurnOutput += text.slice(0, room);
          this.activeTurnOutputTruncated = true;
        }
      }
      this.progress = ((this.progress ?? '') + text).slice(-PROGRESS_TAIL_CHARS);
      this.progressAt = this.now();
      this.emit({
        type: 'text.delta',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        text,
      });
      return;
    }

    const updateKind = asString(update['sessionUpdate']);

    // Guard against mid-session model drift away from Gemini on Antigravity.
    // During 'starting', allow configureSessionModelAndEffort to finish switching
    // away from agy's opening default before enforcing the final Gemini check.
    const updatedModel = extractModelFromUpdate(update);
    if (updatedModel) {
      this.modelUpdateSeq += 1;
      this.activeModel = updatedModel;
      if (this.harnessId === 'antigravity' && this.state !== 'starting' && !isAntigravityGeminiModel(updatedModel)) {
        if (this.acpSessionId && this.stdinSink) {
          try {
            this.sendNotification('session/cancel', { sessionId: this.acpSessionId });
          } catch {
            // Best-effort cancel before failing closed.
          }
        }
        this.failSession(
          'turn',
          `Antigravity switched to non-Gemini/Orchestrator model "${updatedModel}"; stopping session to protect subscription compliance.`,
        );
        void this.drainChild().catch(() => {});
        return;
      }
    }

    if (updateKind === 'tool_call') {
      const toolName = asString(update['title']) ?? asString(update['kind']) ?? 'tool';
      const toolCallId = asString(update['toolCallId']);
      this.emit({
        type: 'tool.started',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        toolName,
        ...(toolCallId !== undefined ? { toolCallId } : {}),
      });
      return;
    }

    if (updateKind === 'tool_call_update') {
      const status = asString(update['status']);
      if (status === 'completed' || status === 'failed') {
        const toolName = asString(update['title']) ?? 'tool';
        const toolCallId = asString(update['toolCallId']);
        let summary: string | undefined;
        if (this.harnessId === 'antigravity' && status === 'failed') {
          const combinedText = `${extractAcpPlainText(update['content'])} ${extractAcpPlainText(update['rawOutput'])}`;
          const cutMatch = ANTIGRAVITY_TOOL_CUT_RE.exec(combinedText);
          if (cutMatch) {
            summary = `Antigravity dropped MCP tool "${cutMatch[1]}" on server "${cutMatch[2]}" (exceeded agy 20k customization token budget).`;
          }
        }
        this.emit({
          type: 'tool.completed',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          toolName,
          ...(toolCallId !== undefined ? { toolCallId } : {}),
          ok: status === 'completed',
          ...(summary !== undefined ? { summary } : {}),
        });
      }
    }
  }

  async prompt(text: string): Promise<HostedHarnessTurnResult> {
    if (!this.acpSessionId || !this.child) {
      throw new Error(`${this.harness.title} ACP harness session is not initialized.`);
    }
    if (this.state === 'stopped' || this.state === 'failed') {
      throw new Error(`${this.harness.title} ACP harness session is ${this.state}.`);
    }
    if (this.activeTurnOutput !== null) {
      throw new Error(`${this.harness.title} ACP harness session already has an active turn.`);
    }
    if (this.turnCount >= this.maxTurns) {
      throw new Error(`${this.harness.title} ACP harness session reached its maxTurns cap (${this.maxTurns}).`);
    }

    this.turnCount += 1;
    this.activeTurnToken += 1;
    const turnId = `acp-turn-${this.turnCount}`;
    this.activeTurnOutput = '';
    this.activeTurnOutputTruncated = false;
    this.beginTurnAbort();
    this.state = 'running';
    this.emit({
      type: 'turn.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId,
      prompt: text,
    });

    let refusalHandled = false;
    try {
      const raw = await this.sendRequest('session/prompt', {
        sessionId: this.acpSessionId,
        prompt: [{ type: 'text', text }],
      });
      const rec = asRecord(raw);
      const stopReason = asString(rec?.['stopReason']) ?? 'end_turn';
      const rawOutput = this.activeTurnOutput ?? '';
      const output = this.activeTurnOutputTruncated
        ? `${rawOutput}\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`
        : rawOutput;
      this.activeTurnOutput = null;
      this.activeTurnOutputTruncated = false;
      this.clearTurnAbort(true);

      // Antigravity reports exhausted plan quota / refusal as typed `stopReason: 'refusal'`.
      if (this.harnessId === 'antigravity' && stopReason === 'refusal') {
        const refusalMessage = output.trim()
          || 'Antigravity refused the turn (Google subscription quota or plan limit reached).';
        refusalHandled = true;
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message: refusalMessage,
        });
        if (this.isLive()) {
          this.state = 'idle';
          this.error = { stage: 'turn', message: refusalMessage };
          this.emit({
            type: 'session.error',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            stage: 'turn',
            message: refusalMessage,
          });
        }
        throw new Error(refusalMessage);
      }

      if (this.isLive()) {
        this.state = 'idle';
      }
      this.emit({
        type: 'turn.completed',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        turnId,
        output,
        stopReason,
      });
      return { output, stopReason, turnId };
    } catch (error) {
      if (refusalHandled) {
        throw error;
      }
      this.activeTurnOutput = null;
      this.activeTurnOutputTruncated = false;
      this.clearTurnAbort(true);
      const message = summarizeError(error);
      if (isRateLimitOrQuotaError(message)) {
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message,
        });
      }
      if (this.isLive()) {
        this.state = 'idle';
        this.error = { stage: 'turn', message };
        this.emit({
          type: 'session.error',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          stage: 'turn',
          message,
        });
      }
      throw error;
    }
  }

  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    if (this.state === 'starting' || this.state === 'stopped' || this.state === 'failed') {
      return { queued: false, reason: `${this.harness.title} ACP harness session is ${this.state}.` };
    }
    if (this.activeTurnOutput !== null) {
      // `agy acp` 1.5.0+ natively steers a running turn when sent a follow-up session/prompt.
      if (this.acpSessionId && this.stdinSink && this.supportsMidTurnSteer()) {
        void this.sendRequest('session/prompt', {
          sessionId: this.acpSessionId,
          prompt: [{ type: 'text', text }],
        }).catch(() => {
          // Mid-turn steer completion/error flows alongside the running turn.
        });
        return { queued: true };
      }
      return { queued: false, reason: `${this.harness.title} ACP harness session already has an active turn.` };
    }
    if (this.turnCount >= this.maxTurns) {
      return { queued: false, reason: `${this.harness.title} ACP harness session reached its maxTurns cap (${this.maxTurns}).` };
    }
    void this.prompt(text).catch(() => {
      // Failure recorded and emitted by prompt().
    });
    return { queued: true };
  }

  async interrupt(): Promise<boolean> {
    if (!this.acpSessionId || !this.stdinSink || this.activeTurnOutput === null) return false;
    this.turnAbort?.abort();
    try {
      this.sendNotification('session/cancel', { sessionId: this.acpSessionId });
      return true;
    } catch {
      return false;
    }
  }

  private async drainChild(): Promise<void> {
    const owned = this.child;
    this.child = null;
    this.stdinSink = null;
    if (owned) {
      await stopAcpChild(owned);
    }
    const reader = this.stdoutReader;
    this.stdoutReader = null;
    if (reader) {
      void reader.cancel().catch(() => {});
    }
    this.stderrTail?.cancel();
  }

  async stop(): Promise<void> {
    if (this.state === 'stopped') return;
    this.state = 'stopped';
    this.completedAt = this.now();
    this.pendingApprovals.clear();
    this.clearTurnAbort(true);
    this.lifetime.abort();
    if (this.acpSessionId && this.stdinSink) {
      try {
        this.sendNotification('session/cancel', { sessionId: this.acpSessionId });
      } catch {
        // Best-effort cancel before drain.
      }
    }
    const stoppedErr = new Error(`${this.harness.title} ACP harness session stopped.`);
    for (const pending of this.pendingRequests.values()) {
      pending.reject(stoppedErr);
    }
    this.pendingRequests.clear();
    this.activeTurnOutput = null;
    this.activeTurnOutputTruncated = false;
    await this.drainChild();
    this.emit({
      type: 'session.stopped',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      reason: 'stopped',
    });
  }
}
