/**
 * Official OpenCode hosted harness adapter via managed local `opencode serve`
 * over loopback-only HTTP + SSE, with automatic fallback to `opencode acp`.
 *
 * Security & ToS-safe anti-ban invariants:
 * - Spawns `opencode serve --hostname 127.0.0.1 --port <ephemeral-port>`
 *   exclusively through `spawnContained` (never an uncontained process spawn).
 * - Generates a fresh cryptographically random per-process Basic-auth password
 *   (`OPENCODE_SERVER_PASSWORD`) and binds strictly to `127.0.0.1`.
 * - Enforces the same hard ToS/anti-ban environment sanitization
 *   (`sanitizeClaudeHostEnvironment` / stripping nested Claude host vars and
 *   forbidden proxy vars like `ANTHROPIC_BASE_URL`, preserving `HOME`, zero
 *   proxy/MITM, honest `GoodVibes` client identity).
 * - Bridges OpenCode server permission events through GoodVibes's unified
 *   `HostedHarnessApprovalHandler` (`approval-router.ts`).
 * - Falls back automatically to `opencode acp` (`AcpBridgeHarnessSession`) if
 *   `opencode serve` is unavailable or fails startup, or when `transport: 'acp'`
 *   is explicitly requested.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { spawnContained, type ContainedProcess } from '../runtime/sandbox/contained-spawn.js';
import { summarizeError } from '../utils/error-display.js';
import { cancelResponseBody, DEFAULT_MAX_RESPONSE_BYTES, readBoundedResponseJson, readBoundedResponseText } from '../utils/bounded-response.js';
import { encodeSafePathSegment } from '../utils/path-segment.js';
import { drainStderrTail } from '../utils/stderr-tail.js';
import { VERSION } from '../version.js';
import { AcpBridgeHarnessSession, type AcpBridgeAdapterDeps } from './acp-bridge-adapter.js';
import { formatHarnessCommandValue } from './approval-router.js';
import {
  buildConciseHarnessAppendPrompt,
  isRateLimitOrQuotaError,
  sanitizeHarnessEnvironment,
} from './env.js';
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
  type HostedHarnessSession,
  type HostedHarnessSessionSnapshot,
  type HostedHarnessSessionState,
  type HostedHarnessStartOptions,
  type HostedHarnessTransport,
  type HostedHarnessTurnResult,
} from './types.js';

export interface OpenCodeChildProcess {
  readonly pid: number;
  readonly stdout: ContainedProcess['stdout'];
  readonly stderr: ContainedProcess['stderr'];
  readonly exited: Promise<number>;
  kill(signal?: Parameters<ContainedProcess['kill']>[0]): void;
}

export type OpenCodeSpawnFn = (
  cmd: string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => OpenCodeChildProcess;

export type OpenCodeFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface OpenCodeAdapterDeps {
  /** Injectable spawn seam for deterministic tests (defaults to `spawnContained`). */
  readonly spawn?: OpenCodeSpawnFn | undefined;
  /** Injectable HTTP/SSE fetch seam for deterministic tests. */
  readonly fetch?: OpenCodeFetchFn | undefined;
  /** Injectable ephemeral loopback port allocator for deterministic tests. */
  readonly allocatePort?: (() => Promise<number>) | undefined;
  /** Injectable per-process password generator for deterministic tests. */
  readonly generatePassword?: (() => string) | undefined;
  /** Dependencies forwarded to the automatic `opencode acp` fallback session. */
  readonly acpDeps?: AcpBridgeAdapterDeps | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly readyPollIntervalMs?: number | undefined;
  readonly stopGraceMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export const OPENCODE_SERVER_USERNAME = 'opencode';

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_READY_POLL_INTERVAL_MS = 40;
const DEFAULT_STOP_GRACE_MS = 2_000;
const DEFAULT_STOP_ABORT_TIMEOUT_MS = 1_500;
const PROGRESS_TAIL_CHARS = 400;
const OUTPUT_CAP_CHARS = 64_000;
const OUTPUT_TRUNCATION_MARKER = `\n[output truncated at ${OUTPUT_CAP_CHARS} characters]`;
const MAX_PART_TEXT_ENTRIES = 128;
const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;
const MAX_SSE_FRAME_CHARS = 4 * 1024 * 1024;
const MAX_HANDLED_PERMISSIONS = 2_048;
const MAX_SSE_RECONNECT_ATTEMPTS = 3;

function capTurnOutput(text: string): string {
  return text.length > OUTPUT_CAP_CHARS
    ? `${text.slice(0, OUTPUT_CAP_CHARS)}${OUTPUT_TRUNCATION_MARKER}`
    : text;
}

interface ActiveTurnTracker {
  readonly turnId: string;
  readonly turnAbort: AbortController;
  readonly cleanupTurnAbort: () => void;
  output: string;
  outputTruncated: boolean;
  sawExplicitDelta: boolean;
  readonly partTextById: Map<string, string>;
  readonly seenToolCalls: Set<string>;
  readonly completedToolCalls: Set<string>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Could not determine ephemeral loopback port for opencode serve.')));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function defaultGeneratePassword(): string {
  return randomBytes(24).toString('base64url');
}

function assertLoopbackBaseUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new Error(`OpenCode HTTP adapter refuses non-loopback endpoint: ${parsed.origin}`);
  }
  return parsed.origin;
}

function buildBasicAuthHeader(password: string): string {
  const encoded = Buffer.from(`${OPENCODE_SERVER_USERNAME}:${password}`, 'utf8').toString('base64');
  return `Basic ${encoded}`;
}

function mapOpenCodeDecision(decision: HostedHarnessApprovalDecision): 'once' | 'always' | 'reject' {
  if (!decision.approved) return 'reject';
  return decision.scope === 'session' ? 'always' : 'once';
}

function inferApprovalKind(toolName: string, typeField: string | undefined): HostedHarnessApprovalKind {
  const combined = `${toolName} ${typeField ?? ''}`.toLowerCase();
  if (combined.includes('bash') || combined.includes('exec') || combined.includes('shell') || combined.includes('command')) {
    return 'command';
  }
  if (combined.includes('edit') || combined.includes('write') || combined.includes('patch') || combined.includes('file')) {
    return 'file-change';
  }
  if (combined.includes('permission') || combined.includes('external_directory')) {
    return 'permissions';
  }
  return 'tool';
}

function describeOpenCodePermission(
  payload: Record<string, unknown>,
  sessionId: string,
  cwd: string,
): { readonly permissionId: string; readonly request: HostedHarnessApprovalRequest } {
  const permissionId = asString(payload['id'])
    ?? asString(payload['permissionID'])
    ?? asString(payload['requestID'])
    ?? `opencode-perm-${randomUUID().slice(0, 8)}`;
  const typeField = asString(payload['type']) ?? asString(payload['permission']);
  const title = asString(payload['title']) ?? asString(payload['description']);
  const metadata = asRecord(payload['metadata']) ?? {};
  const toolName = asString(payload['tool']) ?? typeField ?? 'opencode_action';
  const kind = inferApprovalKind(toolName, typeField);
  const rawPatterns = Array.isArray(payload['patterns'])
    ? (payload['patterns'] as unknown[]).filter((v): v is string => typeof v === 'string')
    : undefined;
  const pattern = rawPatterns !== undefined
    ? rawPatterns.join(', ')
    : asString(payload['pattern']);
  const rawCommandCandidate = metadata['command'] !== undefined && metadata['command'] !== null
    ? metadata['command']
    : payload['command'];
  const rawCommandUnverifiable = rawCommandCandidate !== undefined
    && rawCommandCandidate !== null
    && formatHarnessCommandValue(rawCommandCandidate) === undefined
    && !(typeof rawCommandCandidate === 'string' && rawCommandCandidate.trim().length === 0)
    && !(Array.isArray(rawCommandCandidate) && rawCommandCandidate.every((entry) => typeof entry === 'string'));
  const formattedCommand = kind === 'command'
    ? formatHarnessCommandValue(metadata['command'])
      ?? formatHarnessCommandValue(metadata['cmd'])
      ?? formatHarnessCommandValue(metadata['argv'])
      ?? formatHarnessCommandValue(payload['command'])
      ?? formatHarnessCommandValue(payload['cmd'])
      ?? formatHarnessCommandValue(payload['argv'])
    : undefined;
  const summary = title
    ?? (formattedCommand ? `OpenCode ${toolName}: ${formattedCommand}` : undefined)
    ?? (pattern ? `OpenCode ${toolName}: ${pattern}` : `OpenCode requested ${toolName}`);
  const hasCommandsList = (metadata['commands'] !== undefined && metadata['commands'] !== null)
    || (payload['commands'] !== undefined && payload['commands'] !== null);
  const preserveArrayCommandForArgs = Array.isArray(rawCommandCandidate)
    && (metadata['args'] !== undefined || payload['args'] !== undefined);
  const commandText = kind === 'command' && !rawCommandUnverifiable && !preserveArrayCommandForArgs
    ? formattedCommand ?? (hasCommandsList ? undefined : pattern ?? summary)
    : undefined;
  return {
    permissionId,
    request: {
      requestId: permissionId,
      sessionId,
      harnessId: 'opencode',
      kind,
      toolName,
      summary,
      input: {
        ...metadata,
        ...(payload['command'] !== undefined && (metadata['command'] === undefined || metadata['command'] === null) ? { command: payload['command'] } : {}),
        ...(payload['cmd'] !== undefined && (metadata['cmd'] === undefined || metadata['cmd'] === null) ? { cmd: payload['cmd'] } : {}),
        ...(payload['argv'] !== undefined && (metadata['argv'] === undefined || metadata['argv'] === null) ? { argv: payload['argv'] } : {}),
        ...(payload['commands'] !== undefined && (metadata['commands'] === undefined || metadata['commands'] === null) ? { commands: payload['commands'] } : {}),
        ...(payload['args'] !== undefined && (metadata['args'] === undefined || metadata['args'] === null) ? { args: payload['args'] } : {}),
        ...(payload['cwd'] !== undefined && (metadata['cwd'] === undefined || metadata['cwd'] === null || metadata['cwd'] === '') ? { cwd: payload['cwd'] } : {}),
        ...(payload['working_dir'] !== undefined && (metadata['working_dir'] === undefined || metadata['working_dir'] === null || metadata['working_dir'] === '') ? { working_dir: payload['working_dir'] } : {}),
        ...(payload['env'] !== undefined && (metadata['env'] === undefined || metadata['env'] === null) ? { env: payload['env'] } : {}),
        ...(pattern ? { pattern } : {}),
        ...(rawPatterns !== undefined ? { patterns: rawPatterns } : {}),
        ...(typeField ? { permissionType: typeField } : {}),
        ...(commandText !== undefined ? { command: commandText } : {}),
      },
      cwd,
      ...(asString(payload['reason']) !== undefined ? { reason: asString(payload['reason']) } : {}),
    },
  };
}

function extractPartsText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  const chunks: string[] = [];
  for (const part of parts) {
    const rec = asRecord(part);
    if (!rec) continue;
    const type = asString(rec['type']);
    if (type === 'text' || type === undefined) {
      const text = asString(rec['text']);
      if (text) chunks.push(text);
    }
  }
  return chunks.join('');
}

function buildSanitizedOpenCodeEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  extraEnv: Readonly<Record<string, string | undefined>> | undefined,
  password: string,
): Record<string, string> {
  // Use sanitizeHarnessEnvironment('opencode', ...) so nested Claude/Electron
  // host vars and ANTHROPIC_BASE_URL are stripped while multi-provider OpenCode
  // retains its own configured provider API keys and HOME.
  const sanitized = sanitizeHarnessEnvironment('opencode', baseEnv, {
    ...(extraEnv !== undefined ? { extraEnv } : {}),
  });
  for (const key of Object.keys(sanitized)) {
    const upper = key.toUpperCase();
    if (
      upper === 'OPENCODE_SERVER_PASSWORD'
      || upper === 'OPENCODE_SERVER_USERNAME'
      || upper === 'OPENCODE_SERVER_URL'
    ) {
      delete sanitized[key];
    }
  }
  sanitized['OPENCODE_SERVER_USERNAME'] = OPENCODE_SERVER_USERNAME;
  sanitized['OPENCODE_SERVER_PASSWORD'] = password;
  return sanitized;
}

async function waitForSignalOrDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function stopOpenCodeChild(child: OpenCodeChildProcess, graceMs: number): Promise<void> {
  try {
    child.kill('SIGTERM');
  } catch {
    return;
  }
  const settled = await Promise.race([
    child.exited.then(() => true, () => true),
    new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      void child.exited.then(() => clearTimeout(timer), () => clearTimeout(timer));
    }),
  ]);
  if (!settled) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    await child.exited.catch(() => {});
  }
}

export class OpenCodeHarnessSession implements HostedHarnessSession {
  readonly id: string;
  readonly harnessId = 'opencode' as const;

  private activeTransport: HostedHarnessTransport = 'opencode-http';
  private state: HostedHarnessSessionState = 'starting';
  private readonly startedAt: number;
  private completedAt: number | undefined;
  private progress: string | undefined;
  private progressAt: number | undefined;
  private turnCount = 0;
  private remoteSessionId: string | undefined;
  private readonly pendingApprovals = new Map<string, HostedHarnessApprovalRequest>();
  private approvalSeq = 0;
  private error: { readonly stage: HostedHarnessErrorStage; readonly message: string } | undefined;

  private child: OpenCodeChildProcess | null = null;
  private childStopPromise: Promise<void> | null = null;
  private stdoutTail: { tail(): string } | null = null;
  private stderrTail: { tail(): string } | null = null;
  private baseUrl: string | null = null;
  private authHeader: string | null = null;
  private activeTurn: ActiveTurnTracker | null = null;
  private sseAbort: AbortController | null = null;
  private sseTask: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;
  private readonly handledPermissions = new Set<string>();
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(event: HostedHarnessEvent) => void>();
  private readonly now: () => number;
  private readonly maxTurns: number;
  private readonly approvalHandler: HostedHarnessApprovalHandler;
  private readonly fetchFn: OpenCodeFetchFn;
  private acpFallback: AcpBridgeHarnessSession | null = null;
  private acpUnsubscribe: (() => void) | null = null;

  constructor(
    private readonly harness: DiscoveredHostedHarness,
    private readonly options: HostedHarnessStartOptions,
    private readonly deps: OpenCodeAdapterDeps = {},
  ) {
    this.id = `harness-opencode-${randomUUID().slice(0, 10)}`;
    this.now = deps.now ?? Date.now;
    this.startedAt = this.now();
    this.fetchFn = deps.fetch ?? ((input, init) => fetch(input, init));
    const approvalMode = options.approvalMode ?? 'interactive';
    this.maxTurns = Math.max(
      1,
      options.maxTurns ?? (approvalMode === 'autonomous' ? DEFAULT_AUTONOMOUS_MAX_TURNS : DEFAULT_INTERACTIVE_MAX_TURNS),
    );
    this.approvalHandler = options.approvalHandler ?? (async () => ({
      approved: false,
      reason: 'No approval handler configured for OpenCode CLI harness session.',
    }));
    if (options.onEvent) {
      this.listeners.add(options.onEvent);
    }
  }

  get transport(): HostedHarnessTransport {
    return this.acpFallback ? this.acpFallback.transport : this.activeTransport;
  }

  /**
   * Initialize managed local `opencode serve` on `127.0.0.1:<ephemeral-port>`
   * with a freshly generated per-process Basic-auth password. Falls back
   * automatically to `opencode acp` when `options.transport === 'acp'` or when
   * `opencode serve` fails startup/handshake.
   */
  async initialize(): Promise<void> {
    if (this.options.transport === 'acp') {
      await this.initializeAcpFallback();
      return;
    }

    try {
      await this.initializeServeHttp();
    } catch (serveError) {
      await this.cleanupServeResources();
      if (this.lifetime.signal.aborted) {
        this.failSession('initialize', summarizeError(serveError));
        throw serveError;
      }
      // Automatic fallback to `opencode acp` when `opencode serve` is unavailable.
      try {
        await this.initializeAcpFallback();
      } catch (acpError) {
        const message = `OpenCode serve failed (${summarizeError(serveError)}) and opencode acp fallback failed (${summarizeError(acpError)})`;
        this.failSession('initialize', message);
        throw new Error(message);
      }
    }
  }

  private async initializeAcpFallback(): Promise<void> {
    const acpHarness: DiscoveredHostedHarness = {
      ...this.harness,
      transport: 'acp',
      args: ['acp'],
    };
    const acpOptions: HostedHarnessStartOptions = {
      ...this.options,
      harness: acpHarness,
      onEvent: undefined,
    };
    const fallback = new AcpBridgeHarnessSession(acpHarness, acpOptions, {
      ...(this.deps.acpDeps ?? {}),
      ...(this.deps.baseEnv !== undefined && this.deps.acpDeps?.baseEnv === undefined ? { baseEnv: this.deps.baseEnv } : {}),
      ...(this.deps.handshakeTimeoutMs !== undefined && this.deps.acpDeps?.handshakeTimeoutMs === undefined
        ? { handshakeTimeoutMs: this.deps.handshakeTimeoutMs }
        : {}),
      ...(this.deps.now !== undefined && this.deps.acpDeps?.now === undefined ? { now: this.deps.now } : {}),
    });
    const unsubscribe = fallback.subscribe((event) => {
      this.emit({
        ...event,
        sessionId: this.id,
      });
    });
    this.acpFallback = fallback;
    this.acpUnsubscribe = unsubscribe;
    this.activeTransport = 'acp';
    try {
      await fallback.initialize();
      const snap = fallback.snapshot();
      this.state = snap.state;
      this.remoteSessionId = snap.threadId;
    } catch (error) {
      unsubscribe();
      this.acpUnsubscribe = null;
      this.acpFallback = null;
      throw error;
    }
  }

  private async initializeServeHttp(): Promise<void> {
    const timeoutMs = this.deps.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const pollMs = Math.max(5, this.deps.readyPollIntervalMs ?? DEFAULT_READY_POLL_INTERVAL_MS);
    const port = await (this.deps.allocatePort ?? allocateLoopbackPort)();
    if (this.lifetime.signal.aborted) {
      throw new Error('OpenCode session was stopped during startup.');
    }
    const password = (this.deps.generatePassword ?? defaultGeneratePassword)();
    if (!password || password.length < 16) {
      throw new Error('OpenCode server password must be at least 16 characters.');
    }

    const baseUrl = assertLoopbackBaseUrl(`http://127.0.0.1:${port}`);
    const authHeader = buildBasicAuthHeader(password);
    const env = buildSanitizedOpenCodeEnv(
      this.deps.baseEnv ?? process.env,
      this.options.env,
      password,
    );

    const spawnFn: OpenCodeSpawnFn = this.deps.spawn ?? ((cmd, opts) =>
      spawnContained({
        argv: cmd,
        cwd: opts.cwd,
        env: opts.env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        origin: 'project',
        sandboxPolicy: 'host',
        containment: {
          boundary: 'host-allowed',
          network: 'on',
          writable: [opts.cwd],
          reason: 'Official OpenCode CLI managed local HTTP server (opencode serve on 127.0.0.1)',
        },
      }));

    const cmd = [this.harness.binaryPath, 'serve', '--hostname', '127.0.0.1', '--port', String(port)];
    const ownedChild = spawnFn(cmd, { cwd: this.options.cwd, env });
    this.child = ownedChild;
    this.stdoutTail = drainStderrTail(ownedChild.stdout);
    this.stderrTail = drainStderrTail(ownedChild.stderr);
    this.baseUrl = baseUrl;
    this.authHeader = authHeader;

    let childExitedEarly = false;
    let earlyExitCode: number | null = null;
    const assertChildAlive = (stage: string): void => {
      if (!childExitedEarly) return;
      const detail = this.stderrTail?.tail() || this.stdoutTail?.tail();
      throw new Error(
        detail
          ? `opencode serve exited ${stage} (code ${earlyExitCode ?? '?'}): ${detail}`
          : `opencode serve exited ${stage} (code ${earlyExitCode ?? '?'})`,
      );
    };
    void ownedChild.exited.then((code) => {
      childExitedEarly = true;
      earlyExitCode = code;
      if (this.child !== ownedChild || this.lifetime.signal.aborted || this.state === 'starting') return;
      const detail = this.stderrTail?.tail() || this.stdoutTail?.tail();
      const message = detail
        ? `opencode serve exited (code ${code}): ${detail}`
        : `opencode serve exited unexpectedly (code ${code})`;
      this.failSession('turn', message);
    }, () => {
      childExitedEarly = true;
      if (this.child === ownedChild && !this.lifetime.signal.aborted && this.state !== 'starting') {
        this.failSession('turn', 'opencode serve exited unexpectedly');
      }
    });

    // Wait for readiness: health endpoint responds 200 on our loopback server.
    const deadline = this.now() + timeoutMs;
    const readyController = new AbortController();
    const onLifetimeAbort = (): void => readyController.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });

    try {
      let ready = false;
      while (!ready) {
        if (this.lifetime.signal.aborted) {
          throw new Error('OpenCode session was stopped during startup.');
        }
        assertChildAlive('before becoming ready');
        try {
          const res = await this.request('GET', '/global/health', undefined, readyController.signal);
          await cancelResponseBody(res);
          if (res.ok) {
            ready = true;
            break;
          }
          let effectiveStatus = res.status;
          if (res.status === 404) {
            // Older opencode serve builds expose /session without /global/health.
            const fallbackRes = await this.request('GET', '/session', undefined, readyController.signal);
            await cancelResponseBody(fallbackRes);
            if (fallbackRes.ok) {
              ready = true;
              break;
            }
            effectiveStatus = fallbackRes.status;
          }
          if (effectiveStatus === 401 || effectiveStatus === 403) {
            throw new Error(`opencode serve rejected Basic authentication (HTTP ${effectiveStatus})`);
          }
        } catch (probeError) {
          if (probeError instanceof Error && probeError.message.includes('rejected Basic authentication')) {
            throw probeError;
          }
          // Server still binding; retry until deadline.
        }
        if (this.now() >= deadline) {
          throw new Error(`opencode serve did not become ready on ${baseUrl} within ${timeoutMs}ms`);
        }
        await waitForSignalOrDelay(pollMs, readyController.signal);
      }
    } finally {
      this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
    }

    assertChildAlive('before session creation');

    // Create OpenCode session via loopback HTTP.
    const createRes = await this.request(
      'POST',
      '/session',
      { title: this.options.title ?? `GoodVibes: ${this.options.cwd}` },
      this.lifetime.signal,
    );
    try {
      assertChildAlive('during session creation');
    } catch (error) {
      await cancelResponseBody(createRes);
      throw error;
    }
    if (!createRes.ok) {
      const body = await readBoundedResponseText(createRes, 64 * 1024, 'OpenCode session create error').catch(async () => {
        await cancelResponseBody(createRes);
        return '';
      });
      throw new Error(`opencode serve POST /session failed (HTTP ${createRes.status}): ${body || createRes.statusText}`);
    }
    const createdJson = await readBoundedResponseJson(createRes, DEFAULT_MAX_RESPONSE_BYTES, 'OpenCode session create').catch(async () => {
      await cancelResponseBody(createRes);
      return null;
    }) as unknown;
    assertChildAlive('during session creation');
    const createdRec = asRecord(createdJson);
    const remoteId = asString(createdRec?.['id']) ?? asString(asRecord(createdRec?.['data'])?.['id']);
    if (!remoteId) {
      throw new Error('opencode serve POST /session returned no session id');
    }
    this.remoteSessionId = remoteId;
    this.activeTransport = 'opencode-http';

    await this.startEventStream();
    if (this.lifetime.signal.aborted) {
      throw new Error('OpenCode session was stopped during startup.');
    }
    assertChildAlive('during event stream connection');

    this.state = 'idle';
    this.emit({
      type: 'session.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      threadId: this.remoteSessionId,
    });
  }

  private buildHeaders(hasJsonBody: boolean, acceptSse = false): Record<string, string> {
    if (!this.authHeader) {
      throw new Error('OpenCode HTTP adapter Basic auth credentials are not initialized.');
    }
    return {
      Authorization: this.authHeader,
      'User-Agent': `GoodVibes/${VERSION}`,
      'X-GoodVibes-Client': `GoodVibes/${VERSION}`,
      'x-opencode-directory': this.options.cwd,
      ...(hasJsonBody ? { 'Content-Type': 'application/json' } : {}),
      ...(acceptSse ? { Accept: 'text/event-stream' } : { Accept: 'application/json' }),
    };
  }

  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
    acceptSse = false,
  ): Promise<Response> {
    if (!this.baseUrl) {
      throw new Error('OpenCode HTTP adapter base URL is not initialized.');
    }
    const origin = assertLoopbackBaseUrl(this.baseUrl);
    const url = new URL(path, origin);
    if (url.origin !== origin) {
      throw new Error(`OpenCode HTTP adapter refuses mismatched request origin: ${url.origin} (expected ${origin})`);
    }
    return this.fetchFn(url.toString(), {
      method,
      headers: this.buildHeaders(body !== undefined, acceptSse),
      redirect: 'error',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  private async consumeSseStream(
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines: string[] = [];
    let dataChars = 0;
    let droppingOversizedFrame = false;
    let sawChunk = false;

    const flushFrame = (): void => {
      if (droppingOversizedFrame) {
        dataLines = [];
        dataChars = 0;
        droppingOversizedFrame = false;
        return;
      }
      if (dataLines.length === 0) return;
      const raw = dataLines.join('\n').trim();
      dataLines = [];
      dataChars = 0;
      if (!raw || raw === '[DONE]') return;
      try {
        const parsed = JSON.parse(raw) as unknown;
        this.handleSsePayload(parsed);
      } catch {
        // Ignore malformed SSE comment/heartbeat frames.
      }
    };

    const onAbort = (): void => {
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) break;
        if (!value || value.byteLength === 0) continue;
        sawChunk = true;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          dataLines = [];
          dataChars = 0;
          droppingOversizedFrame = true;
          const firstNewline = buffer.indexOf('\n');
          if (firstNewline < 0) {
            buffer = '';
            continue;
          }
          let remainder = buffer.slice(firstNewline + 1);
          if (remainder.length > MAX_SSE_BUFFER_CHARS) {
            const lastNewline = remainder.lastIndexOf('\n');
            const discarded = lastNewline >= 0 ? remainder.slice(0, lastNewline + 1) : remainder;
            droppingOversizedFrame = !/\r?\n\r?\n$/.test(discarded);
            remainder = lastNewline >= 0 ? remainder.slice(lastNewline + 1) : '';
            if (remainder.length > MAX_SSE_BUFFER_CHARS) {
              remainder = '';
              droppingOversizedFrame = true;
            }
          }
          buffer = remainder;
          if (!buffer) continue;
        }
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line === '') {
            flushFrame();
            continue;
          }
          if (line.startsWith('data:')) {
            if (droppingOversizedFrame) continue;
            const data = line.slice(5).trimStart();
            dataChars += data.length + 1;
            if (dataChars > MAX_SSE_FRAME_CHARS) {
              dataLines = [];
              dataChars = 0;
              droppingOversizedFrame = true;
              continue;
            }
            dataLines.push(data);
          }
        }
      }
      if (!signal.aborted) {
        flushFrame();
      }
      return sawChunk;
    } finally {
      signal.removeEventListener('abort', onAbort);
      await reader.cancel().catch(() => {});
      try {
        reader.releaseLock();
      } catch {
        // Lock already released.
      }
    }
  }

  private async startEventStream(): Promise<void> {
    const controller = new AbortController();
    this.sseAbort = controller;
    const onLifetimeAbort = (): void => controller.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });

    let initialRes: Response;
    try {
      initialRes = await this.request('GET', '/event', undefined, controller.signal, true);
    } catch (error) {
      this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      this.sseAbort = null;
      throw error;
    }

    if (!initialRes.ok || !initialRes.body) {
      await cancelResponseBody(initialRes);
      this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      this.sseAbort = null;
      throw new Error(`opencode serve GET /event failed (HTTP ${initialRes.status})`);
    }

    const initialBody = initialRes.body;
    const baseBackoffMs = Math.max(5, this.deps.readyPollIntervalMs ?? DEFAULT_READY_POLL_INTERVAL_MS);

    this.sseTask = (async () => {
      try {
        let currentBody: ReadableStream<Uint8Array> | null = initialBody;
        let reconnectAttempts = 0;

        while (!controller.signal.aborted && !this.lifetime.signal.aborted && this.isLive()) {
          let streamError: unknown;
          if (currentBody) {
            try {
              const sawChunk = await this.consumeSseStream(currentBody, controller.signal);
              if (sawChunk) {
                reconnectAttempts = 0;
              }
            } catch (error) {
              streamError = error;
            }
            currentBody = null;
          }

          if (controller.signal.aborted || this.lifetime.signal.aborted || !this.isLive()) {
            break;
          }

          let reconnected = false;
          let lastReconnectError = streamError ? summarizeError(streamError) : 'SSE stream closed unexpectedly';
          while (
            reconnectAttempts < MAX_SSE_RECONNECT_ATTEMPTS
            && !controller.signal.aborted
            && !this.lifetime.signal.aborted
            && this.isLive()
          ) {
            reconnectAttempts += 1;
            const delayMs = baseBackoffMs * (2 ** (reconnectAttempts - 1));
            await waitForSignalOrDelay(delayMs, controller.signal);
            if (controller.signal.aborted || this.lifetime.signal.aborted || !this.isLive()) {
              break;
            }
            try {
              const res = await this.request('GET', '/event', undefined, controller.signal, true);
              if (res.ok && res.body) {
                currentBody = res.body;
                reconnected = true;
                break;
              }
              await cancelResponseBody(res);
              lastReconnectError = `HTTP ${res.status}`;
            } catch (error) {
              lastReconnectError = summarizeError(error);
            }
          }

          if (!reconnected) {
            if (!controller.signal.aborted && !this.lifetime.signal.aborted && this.isLive()) {
              this.failSession(
                'turn',
                `opencode serve event stream disconnected after ${MAX_SSE_RECONNECT_ATTEMPTS} reconnect attempts: ${lastReconnectError}`,
              );
            }
            break;
          }
        }
      } finally {
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      }
    })();
  }

  private handleSsePayload(raw: unknown): void {
    const outer = asRecord(raw);
    if (!outer) return;
    // OpenCode global events may wrap payload under `{ payload: { type, properties } }` or emit `{ type, properties }` directly.
    const event = asRecord(outer['payload']) ?? outer;
    const type = asString(event['type']);
    const props = asRecord(event['properties']) ?? event;
    if (!type) return;

    const eventSessionId = asString(props['sessionID'])
      ?? asString(props['sessionId'])
      ?? asString(asRecord(props['part'])?.['sessionID'])
      ?? asString(asRecord(props['info'])?.['sessionID']);
    if (eventSessionId && this.remoteSessionId && eventSessionId !== this.remoteSessionId) {
      return;
    }

    if (type === 'permission.updated' || type === 'permission.asked') {
      void this.handlePermissionEvent(props);
      return;
    }

    if (type === 'message.part.delta') {
      const delta = asString(props['delta']) ?? asString(props['text']);
      if (delta) {
        this.recordDelta(delta, true);
      }
      return;
    }

    if (type === 'message.part.updated') {
      const part = asRecord(props['part']) ?? props;
      const partType = asString(part['type']);
      const delta = asString(props['delta']);
      if (delta) {
        this.recordDelta(delta, true);
        return;
      }
      if (partType === 'text') {
        const text = asString(part['text']);
        if (text && this.activeTurn && !this.activeTurn.sawExplicitDelta) {
          const partId = asString(part['id']) ?? '__default__';
          const prev = this.activeTurn.partTextById.get(partId) ?? '';
          const boundedText = text.length > OUTPUT_CAP_CHARS ? text.slice(0, OUTPUT_CAP_CHARS) : text;
          const setBoundedPart = (value: string): void => {
            if (!this.activeTurn) return;
            if (!this.activeTurn.partTextById.has(partId) && this.activeTurn.partTextById.size >= MAX_PART_TEXT_ENTRIES) {
              const oldest = this.activeTurn.partTextById.keys().next().value;
              if (oldest !== undefined) this.activeTurn.partTextById.delete(oldest);
            }
            this.activeTurn.partTextById.set(partId, value);
          };
          if (boundedText === prev) {
            if (text.length > OUTPUT_CAP_CHARS) this.activeTurn.outputTruncated = true;
            return;
          }
          if (boundedText.startsWith(prev)) {
            const suffix = boundedText.slice(prev.length);
            setBoundedPart(boundedText);
            if (suffix) {
              this.recordDelta(suffix, false);
            }
          } else {
            setBoundedPart(boundedText);
            if (prev.length === 0) {
              this.recordDelta(boundedText, false);
            }
          }
          if (text.length > OUTPUT_CAP_CHARS) {
            this.activeTurn.outputTruncated = true;
          }
        }
        return;
      }
      if (partType === 'tool') {
        const toolName = asString(part['tool']) ?? asString(part['name']) ?? 'tool';
        const callId = asString(part['callID']) ?? asString(part['id']) ?? `${toolName}-${this.now()}`;
        const stateRec = asRecord(part['state']);
        const status = asString(stateRec?.['status']) ?? asString(part['status']);
        const title = asString(stateRec?.['title']) ?? asString(part['title']);
        if ((status === 'running' || status === 'pending' || !status) && this.activeTurn && !this.activeTurn.seenToolCalls.has(callId)) {
          this.activeTurn.seenToolCalls.add(callId);
          this.emit({
            type: 'tool.started',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            toolName,
            toolCallId: callId,
            ...(title !== undefined ? { summary: title } : {}),
          });
        } else if ((status === 'completed' || status === 'error') && this.activeTurn && !this.activeTurn.completedToolCalls.has(callId)) {
          this.activeTurn.completedToolCalls.add(callId);
          this.emit({
            type: 'tool.completed',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            toolName,
            toolCallId: callId,
            ok: status === 'completed',
            ...(title !== undefined ? { summary: title } : {}),
          });
        }
      }
      return;
    }

    if (type === 'session.error') {
      const errRec = asRecord(props['error']);
      const message = asString(errRec?.['message']) ?? asString(props['message']) ?? 'OpenCode session error';
      if (isRateLimitOrQuotaError(message)) {
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message,
        });
      }
    }
  }

  private recordDelta(text: string, explicitDelta: boolean): void {
    if (!text) return;
    if (this.activeTurn) {
      if (!this.activeTurn.outputTruncated) {
        const room = OUTPUT_CAP_CHARS - this.activeTurn.output.length;
        if (room <= 0) {
          this.activeTurn.outputTruncated = true;
        } else if (text.length <= room) {
          this.activeTurn.output += text;
        } else {
          this.activeTurn.output += text.slice(0, room);
          this.activeTurn.outputTruncated = true;
        }
      }
      if (explicitDelta) {
        this.activeTurn.sawExplicitDelta = true;
      }
    }
    const merged = `${this.progress ?? ''}${text}`;
    this.progress = merged.length > PROGRESS_TAIL_CHARS ? merged.slice(-PROGRESS_TAIL_CHARS) : merged;
    this.progressAt = this.now();
    this.emit({
      type: 'text.delta',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.progressAt,
      text,
    });
  }

  private async handlePermissionEvent(payload: Record<string, unknown>): Promise<void> {
    if (!this.remoteSessionId) return;
    const { permissionId, request } = describeOpenCodePermission(payload, this.id, this.options.cwd);
    if (this.handledPermissions.has(permissionId)) return;
    if (this.handledPermissions.size >= MAX_HANDLED_PERMISSIONS) {
      const oldest = this.handledPermissions.values().next().value;
      if (oldest !== undefined) {
        this.handledPermissions.delete(oldest);
      }
    }
    this.handledPermissions.add(permissionId);

    const approvalKey = `${request.requestId}:${++this.approvalSeq}`;
    this.pendingApprovals.set(approvalKey, request);
    if (this.isLive()) {
      this.state = 'awaiting-approval';
    }
    this.emit({
      type: 'approval.requested',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      request,
    });

    const approvalSignal = this.activeTurn?.turnAbort.signal ?? this.lifetime.signal;
    let decision: HostedHarnessApprovalDecision;
    try {
      decision = await this.approvalHandler(request, approvalSignal);
    } catch (error) {
      decision = { approved: false, reason: summarizeError(error) };
    } finally {
      this.pendingApprovals.delete(approvalKey);
      if (this.pendingApprovals.size === 0 && this.state === 'awaiting-approval') {
        this.state = this.activeTurn ? 'running' : 'idle';
      }
    }

    this.emit({
      type: 'approval.resolved',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      requestId: request.requestId,
      decision,
    });

    if (this.lifetime.signal.aborted) return;
    const reply = mapOpenCodeDecision(decision);
    let permissionPath: string;
    try {
      permissionPath = `/session/${encodeSafePathSegment(this.remoteSessionId, 'session ID')}/permissions/${encodeSafePathSegment(permissionId, 'permission ID')}`;
    } catch {
      return;
    }
    try {
      const res = await this.request(
        'POST',
        permissionPath,
        { response: reply },
        this.lifetime.signal,
      );
      await cancelResponseBody(res);
    } catch {
      // Best-effort permission reply.
    }
  }

  snapshot(): HostedHarnessSessionSnapshot {
    if (this.acpFallback) {
      const snap = this.acpFallback.snapshot();
      return {
        ...snap,
        id: this.id,
      };
    }
    const pendingApproval = this.pendingApprovals.values().next().value;
    const title = this.options.title ?? `${this.harness.title}: ${this.options.cwd}`;
    return {
      id: this.id,
      harnessId: this.harnessId,
      transport: this.activeTransport,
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
      ...(this.options.model !== undefined ? { model: this.options.model } : {}),
      ...(this.remoteSessionId !== undefined ? { threadId: this.remoteSessionId } : {}),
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

  private createTurnAbort(): { readonly turnAbort: AbortController; readonly cleanupTurnAbort: () => void } {
    const turnAbort = new AbortController();
    if (this.lifetime.signal.aborted) {
      turnAbort.abort();
      return { turnAbort, cleanupTurnAbort: () => {} };
    }
    const onLifetimeAbort = (): void => turnAbort.abort();
    this.lifetime.signal.addEventListener('abort', onLifetimeAbort, { once: true });
    return {
      turnAbort,
      cleanupTurnAbort: () => {
        this.lifetime.signal.removeEventListener('abort', onLifetimeAbort);
      },
    };
  }

  private clearActiveTurn(abort: boolean): void {
    const current = this.activeTurn;
    this.activeTurn = null;
    if (!current) return;
    if (abort) {
      current.turnAbort.abort();
    }
    current.cleanupTurnAbort();
  }

  private failSession(stage: HostedHarnessErrorStage, message: string): void {
    if (this.state === 'stopped' || this.state === 'failed') return;
    this.state = 'failed';
    this.completedAt = this.now();
    this.error = { stage, message };
    this.pendingApprovals.clear();
    this.clearActiveTurn(true);
    this.lifetime.abort();
    void this.stopOwnedChild();
    this.emit({
      type: 'session.error',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      stage,
      message,
    });
  }

  async prompt(text: string): Promise<HostedHarnessTurnResult> {
    if (this.acpFallback) {
      return this.acpFallback.prompt(text);
    }
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('Cannot send an empty prompt to OpenCode.');
    }
    if (!this.isLive() || !this.remoteSessionId) {
      throw new Error(`OpenCode harness session ${this.id} is not live (state=${this.state}).`);
    }
    if (this.activeTurn) {
      throw new Error(`OpenCode harness session ${this.id} already has an active turn.`);
    }
    if (this.turnCount >= this.maxTurns) {
      const message = `Hosted OpenCode session reached its bounded turn cap (${this.maxTurns}).`;
      this.emit({
        type: 'session.error',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        stage: 'turn',
        message,
      });
      throw new Error(message);
    }

    this.turnCount += 1;
    const turnId = `opencode-turn-${this.turnCount}`;
    const { turnAbort, cleanupTurnAbort } = this.createTurnAbort();
    this.state = 'running';
    this.activeTurn = {
      turnId,
      turnAbort,
      cleanupTurnAbort,
      output: '',
      outputTruncated: false,
      sawExplicitDelta: false,
      partTextById: new Map(),
      seenToolCalls: new Set(),
      completedToolCalls: new Set(),
    };
    this.emit({
      type: 'turn.started',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      turnId,
      prompt: trimmed,
    });

    const mcpServerNames = this.options.mcpServers ? Object.keys(this.options.mcpServers) : undefined;
    const appendSystem = buildConciseHarnessAppendPrompt({
      cwd: this.options.cwd,
      ...(mcpServerNames !== undefined ? { mcpServerNames } : {}),
      ...(this.options.systemPromptAppend !== undefined ? { extraAppend: this.options.systemPromptAppend } : {}),
    });

    let rateLimitedEmitted = false;
    try {
      const res = await this.request(
        'POST',
        `/session/${encodeSafePathSegment(this.remoteSessionId, 'session ID')}/message`,
        {
          parts: [{ type: 'text', text: trimmed }],
          ...(this.options.model !== undefined ? { model: this.options.model } : {}),
          ...(appendSystem ? { system: appendSystem } : {}),
        },
        turnAbort.signal,
      );

      if (res.status === 429) {
        const retryAfterRaw = res.headers.get('retry-after');
        const retryAfterSec = retryAfterRaw ? Number.parseFloat(retryAfterRaw) : Number.NaN;
        const detail = await readBoundedResponseText(res, 64 * 1024, 'OpenCode rate limit').catch(() => '') || 'HTTP 429 Too Many Requests';
        rateLimitedEmitted = true;
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message: detail,
          ...(Number.isFinite(retryAfterSec) ? { retryAfterMs: Math.round(retryAfterSec * 1000) } : {}),
        });
        throw new Error(`OpenCode rate limited (HTTP 429): ${detail}`);
      }

      if (!res.ok) {
        const detail = await readBoundedResponseText(res, 64 * 1024, 'OpenCode error').catch(() => '') || res.statusText;
        if (isRateLimitOrQuotaError(detail)) {
          rateLimitedEmitted = true;
          this.emit({
            type: 'rate.limited',
            sessionId: this.id,
            harnessId: this.harnessId,
            at: this.now(),
            message: detail,
          });
        }
        throw new Error(`OpenCode prompt failed (HTTP ${res.status}): ${detail}`);
      }

      const payload = await readBoundedResponseJson(res, DEFAULT_MAX_RESPONSE_BYTES, 'OpenCode response').catch(() => null) as unknown;
      const rec = asRecord(payload);
      const info = asRecord(rec?.['info']);
      const tokens = asRecord(info?.['tokens']);
      const cache = asRecord(tokens?.['cache']);
      const inputTokens = asNumber(tokens?.['input']);
      const outputTokens = asNumber(tokens?.['output']);
      const cacheReadTokens = asNumber(cache?.['read']);
      const costUsd = asNumber(info?.['cost']);
      if (
        inputTokens !== undefined
        || outputTokens !== undefined
        || cacheReadTokens !== undefined
        || costUsd !== undefined
      ) {
        this.emit({
          type: 'usage.updated',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(costUsd !== undefined ? { costUsd } : {}),
        });
      }

      const responseText = extractPartsText(rec?.['parts']) || asString(rec?.['output']) || '';
      const streamedOutput = this.activeTurn?.output ?? '';
      if (responseText && this.activeTurn) {
        if (streamedOutput.length === 0) {
          this.recordDelta(responseText, false);
        } else if (!this.activeTurn.outputTruncated && responseText.startsWith(streamedOutput) && responseText.length > streamedOutput.length) {
          this.recordDelta(responseText.slice(streamedOutput.length), false);
        }
      }

      const currentOutput = this.activeTurn?.output ?? '';
      const truncated = this.activeTurn?.outputTruncated ?? false;
      const rawOutput = truncated
        ? currentOutput
        : (responseText.length > currentOutput.length ? responseText : (currentOutput || responseText));
      const output = truncated
        ? `${rawOutput.slice(0, OUTPUT_CAP_CHARS)}${OUTPUT_TRUNCATION_MARKER}`
        : capTurnOutput(rawOutput);
      const stopReason = asString(info?.['finish']) ?? 'end_turn';
      this.clearActiveTurn(false);
      if (this.isLive()) this.state = 'idle';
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
      this.clearActiveTurn(false);
      if (this.isLive()) this.state = 'idle';
      const message = summarizeError(error);
      if (!rateLimitedEmitted && isRateLimitOrQuotaError(message)) {
        rateLimitedEmitted = true;
        this.emit({
          type: 'rate.limited',
          sessionId: this.id,
          harnessId: this.harnessId,
          at: this.now(),
          message,
        });
      }
      this.emit({
        type: 'session.error',
        sessionId: this.id,
        harnessId: this.harnessId,
        at: this.now(),
        stage: 'turn',
        message,
      });
      throw error;
    }
  }

  steer(text: string): { readonly queued: true } | { readonly queued: false; readonly reason: string } {
    if (this.acpFallback) {
      return this.acpFallback.steer(text);
    }
    const trimmed = text.trim();
    if (!trimmed) return { queued: false, reason: 'Prompt text is empty.' };
    if (!this.isLive()) return { queued: false, reason: `Session is ${this.state}.` };
    if (this.activeTurn) {
      return { queued: false, reason: 'An OpenCode turn is already running; interrupt it before sending another prompt.' };
    }
    void this.prompt(trimmed).catch(() => {});
    return { queued: true };
  }

  async interrupt(): Promise<boolean> {
    if (this.acpFallback) {
      return this.acpFallback.interrupt();
    }
    if (!this.activeTurn || !this.remoteSessionId) return false;
    this.activeTurn.turnAbort.abort();
    const timeoutMs = Math.max(10, Math.min(this.deps.stopGraceMs ?? DEFAULT_STOP_ABORT_TIMEOUT_MS, DEFAULT_STOP_ABORT_TIMEOUT_MS));
    try {
      const res = await this.request(
        'POST',
        `/session/${encodeSafePathSegment(this.remoteSessionId, 'session ID')}/abort`,
        {},
        AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs)]),
      );
      await cancelResponseBody(res);
      return res.ok;
    } catch {
      return false;
    }
  }

  private stopOwnedChild(): Promise<void> {
    const ownedChild = this.child;
    this.child = null;
    if (ownedChild) {
      const stop = stopOpenCodeChild(ownedChild, this.deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS).catch(() => {});
      this.childStopPromise = this.childStopPromise
        ? this.childStopPromise.then(() => stop)
        : stop;
    }
    return this.childStopPromise ?? Promise.resolve();
  }

  private async cleanupServeResources(): Promise<void> {
    this.sseAbort?.abort();
    this.sseAbort = null;
    if (this.sseTask) {
      await this.sseTask.catch(() => {});
      this.sseTask = null;
    }
    await this.stopOwnedChild();
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    if (this.state === 'stopped') return;
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    if (this.acpFallback) {
      this.state = 'stopped';
      this.completedAt = this.now();
      this.pendingApprovals.clear();
      this.lifetime.abort();
      try {
        await this.acpFallback.stop();
      } finally {
        this.acpUnsubscribe?.();
        this.acpUnsubscribe = null;
      }
      return;
    }
    const hadActiveTurn = this.activeTurn !== null;
    const remoteSessionId = this.remoteSessionId;
    this.state = 'stopped';
    this.completedAt = this.now();
    this.pendingApprovals.clear();

    if (hadActiveTurn && remoteSessionId && this.baseUrl && this.authHeader) {
      const abortTimeoutMs = Math.max(
        10,
        Math.min(this.deps.stopGraceMs ?? DEFAULT_STOP_ABORT_TIMEOUT_MS, DEFAULT_STOP_ABORT_TIMEOUT_MS),
      );
      try {
        const res = await this.request(
          'POST',
          `/session/${encodeSafePathSegment(remoteSessionId, 'session ID')}/abort`,
          {},
          AbortSignal.timeout(abortTimeoutMs),
        );
        await cancelResponseBody(res);
      } catch {
        // Best-effort abort before tearing down the managed server.
      }
    }

    this.clearActiveTurn(true);
    this.lifetime.abort();
    await this.cleanupServeResources();
    this.emit({
      type: 'session.stopped',
      sessionId: this.id,
      harnessId: this.harnessId,
      at: this.now(),
      reason: 'stopped',
    });
  }
}

/**
 * Factory for the managed local `opencode serve` HTTP + SSE harness adapter
 * (with automatic fallback to `opencode acp`).
 */
export function createOpenCodeHarnessAdapter(
  harness: DiscoveredHostedHarness,
  options: HostedHarnessStartOptions,
  deps: OpenCodeAdapterDeps = {},
): OpenCodeHarnessSession {
  return new OpenCodeHarnessSession(harness, options, deps);
}
