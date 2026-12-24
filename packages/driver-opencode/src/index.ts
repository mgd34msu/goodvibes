import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord, RiskClass } from '@goodvibes/contracts';
import { AcpAgentDriver, acpChildEnvironment, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  buildConciseHarnessAppendPrompt,
  buildOpenCodeAcpHarnessEnv,
  buildOpenCodeHarnessEnv,
  collectAllowedSecretEnvKeys,
  createStderrRingBuffer,
  drainStream,
  evaluateReadOnlyWorkspaceRootDeny,
  extractHarnessApprovalTargets,
  formatHandoffPrefix,
  hasHarnessWritePayload,
  isRateLimitOrQuotaError,
  OPENCODE_ALLOWED_LLM_API_KEYS,
  partitionWorkspaceBinds,
  redactLocalText,
  resolveEffectiveHarnessRiskClass,
  resolveEffectiveTurnInputParty,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  resolveSafeProbeCwd,
  sanitizeMcpServers,
  type AgentDriver,
  type DriverModelInfo,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverTurnUsage,
  type DriverUsageLimits,
} from '@goodvibes/driver-core';
import {
  ContainmentUnavailableError,
  readBoundedJsonStrict,
  readBoundedTextStrict,
  spawnContainedProcess,
  stopChildGracefully,
  type ContainedProcessHandle,
  type SpawnSandboxPolicy,
} from '@goodvibes/sandbox';
import { openCodeToolOutput } from './tool-display.ts';
import { unrefTimer } from '@goodvibes/contracts';
import {
  allocateLoopbackPort,
  assertLoopbackBaseUrl,
  buildOpenCodePermissionRules,
  encodeSafePathSegment,
  extractOpenCodeRateLimitHeaders,
  isValidOpenCodeHealthResponse,
  probeOpenCodeUsageHttp,
  rollbackOpenCodeSessionHttp,
  steerOpenCodeSessionHttp,
  updateOpenCodePartTextState,
  type OpenCodeSseStreamState,
} from './session-controls.ts';

export {
  allocateLoopbackPort,
  assertLoopbackBaseUrl,
  extractOpenCodeRateLimitHeaders,
  parseOpenCodeUsageJson,
  updateOpenCodePartTextState,
  type OpenCodeSseStreamState,
} from './session-controls.ts';

export type OpenCodeFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenCodeDriverOptions {
  readonly binaryPath?: string | undefined;
  /** Optional already-running loopback HTTP server URL (for managed or test servers). */
  readonly baseUrl?: string | undefined;
  readonly password?: string | undefined;
  readonly transport?: 'http' | 'acp' | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  /** Enforce fail-closed OS containment (`boundary: 'required'` and upgrading `'host'` -> `'contain'`). */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly fetchImpl?: OpenCodeFetchLike | undefined;
  readonly acpSpawnImpl?: AcpSpawnFn | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
  readonly onContainmentFallback?: ((warning: string) => void) | undefined;
  /** Optional upper-bound timeout for a single OpenCode HTTP message turn (default: 15 minutes). */
  readonly turnTimeoutMs?: number | undefined;
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_SSE_STREAM_BYTES = 64 * 1024 * 1024;
const DEFAULT_OPENCODE_TURN_TIMEOUT_MS = 15 * 60_000;
const OPENCODE_CONTROL_POST_TIMEOUT_MS = 5_000;
const MAX_EVENT_BUS_RECONNECTS = 64;
const MAX_CONSECUTIVE_EVENT_ERRORS = 16;
const MAX_HANDLED_PERMISSIONS = 2_048;
const MAX_OPENCODE_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_JSON_BYTES = 8 * 1024 * 1024;
const READ_ONLY_PROBE_PERMISSION: Readonly<Record<string, 'deny'>> = {
  '*': 'deny',
  bash: 'deny',
  edit: 'deny',
  write: 'deny',
  patch: 'deny',
  multiedit: 'deny',
  webfetch: 'deny',
  external_directory: 'deny',
};

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Encode `x-opencode-directory` safely for Fetch ByteString headers (ASCII stays verbatim; non-ASCII/control bytes percent-encode). */
export function encodeOpenCodeDirectoryHeader(cwd: string): string {
  return /[^\x20-\x7E]/.test(cwd) ? encodeURIComponent(cwd) : cwd;
}

export class OpenCodeAgentDriver implements AgentDriver {
  readonly id = 'opencode' as const;
  readonly displayName = 'OpenCode';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: true,
    usageProbe: true,
  } as const;

  private lastUsageLimits: DriverUsageLimits | undefined;
  private readonly activeUsageProbers = new Set<() => Promise<DriverUsageLimits | undefined>>();

  constructor(private readonly options: OpenCodeDriverOptions = {}) {}

  async probeUsage(): Promise<DriverUsageLimits> {
    for (const prober of [...this.activeUsageProbers].reverse()) {
      try {
        const live = await prober();
        if (live?.available) {
          this.lastUsageLimits = live;
          return live;
        }
      } catch {
        // Fall through to baseUrl probe or cached limits
      }
    }
    if (this.options.baseUrl) {
      try {
        const baseClean = assertLoopbackBaseUrl(this.options.baseUrl);
        const headers: Record<string, string> = {
          accept: 'application/json',
          'user-agent': 'GoodVibes/4.1.0',
          'x-goodvibes-client': 'goodvibes',
        };
        if (this.options.password) {
          headers['authorization'] = `Basic ${Buffer.from(`opencode:${this.options.password}`).toString('base64')}`;
        }
        const probed = await probeOpenCodeUsageHttp({
          baseClean,
          fetchImpl: this.options.fetchImpl ?? fetch,
          headers,
        });
        if (probed?.available) {
          this.lastUsageLimits = probed;
          return probed;
        }
      } catch {
        // Fall through to cached or unavailable fallback
      }
    }
    if (this.lastUsageLimits?.available) {
      return this.lastUsageLimits;
    }
    return {
      driverId: 'opencode',
      available: false,
      summary: 'OpenCode server did not advertise usage limits',
      windows: [],
    };
  }

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'opencode';
    const found = this.options.baseUrl || this.options.acpSpawnImpl ? bin : resolveHarnessBinary(bin);
    const home = homedir();
    const hasLocalAuth = Boolean(
      this.options.baseUrl
      || this.options.acpSpawnImpl
      || (home && (existsSync(join(home, '.local', 'share', 'opencode', 'auth.json')) || existsSync(join(home, '.config', 'opencode')))),
    );
    return {
      id: 'opencode',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasLocalAuth,
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async probeModels(): Promise<readonly DriverModelInfo[]> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    let baseClean: string;
    let password = this.options.password;
    let ephemeralProc: ContainedProcessHandle | null = null;
    const probeStreamAbort = new AbortController();
    try {
      if (this.options.baseUrl) {
        baseClean = assertLoopbackBaseUrl(this.options.baseUrl);
      } else {
        const bin = this.options.binaryPath ?? resolveHarnessBinary('opencode');
        if (!bin || this.options.acpSpawnImpl) return [];
        try {
          const port = await allocateLoopbackPort();
          baseClean = `http://127.0.0.1:${port}`;
          password = password && password.length >= 16 ? password : randomBytes(24).toString('base64url');
          const env = buildOpenCodeHarnessEnv(process.env, password, {
            OPENCODE_PERMISSION: JSON.stringify(READ_ONLY_PROBE_PERMISSION),
            OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission: READ_ONLY_PROBE_PERMISSION }),
          });
          const allowedSecretEnvKeys = collectAllowedSecretEnvKeys(env, [
            ...OPENCODE_ALLOWED_LLM_API_KEYS,
            'OPENCODE_SERVER_PASSWORD',
          ]);
          const binds = resolveHarnessSandboxBinds('opencode', { env });
          const requireOsContainment =
            typeof this.options.requireOsContainment === 'function'
              ? this.options.requireOsContainment()
              : this.options.requireOsContainment === true;
          const requestedSandboxPolicy = this.options.sandboxPolicy ?? 'contain';
          const effectiveSandboxPolicy: SpawnSandboxPolicy =
            requireOsContainment && requestedSandboxPolicy === 'host' ? 'contain' : requestedSandboxPolicy;
          const spawnContained = this.options.spawnContainedImpl ?? spawnContainedProcess;
          let probeFallbackNotified = false;
          const notifyProbeFallback = (warning: string): void => {
            if (probeFallbackNotified) return;
            probeFallbackNotified = true;
            if (this.options.onContainmentFallback) {
              this.options.onContainmentFallback(warning);
            } else {
              console.warn(`[goodvibes:opencode] ${warning}`);
            }
          };
          ephemeralProc = spawnContained([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
            cwd: resolveSafeProbeCwd(),
            env,
            allowSecretEnvKeys: allowedSecretEnvKeys,
            sandboxPolicy: effectiveSandboxPolicy,
            boundary: requireOsContainment ? 'required' : 'host-allowed',
            isolateNetwork: false,
            extraRoBinds: binds.extraRoBinds,
            extraRwBinds: binds.extraRwBinds,
            onContainmentFallback: notifyProbeFallback,
          });
          if (ephemeralProc.containmentStatus === 'unavailable' && ephemeralProc.containmentWarning) {
            notifyProbeFallback(ephemeralProc.containmentWarning);
          }
        } catch {
          return [];
        }
        void drainStream(ephemeralProc.stdout, undefined, probeStreamAbort.signal);
        void drainStream(ephemeralProc.stderr, undefined, probeStreamAbort.signal);
        let childExited = false;
        void ephemeralProc.exited.then(() => { childExited = true; }).catch(() => { childExited = true; });
        const deadline = Date.now() + 5_000;
        const probeAuth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
        let healthReady = false;
        let portConflict = false;
        while (Date.now() < deadline && !childExited) {
          let ready = false;
          try {
            // Probe unauthenticated first so we never send Basic auth credentials to an
            // unauthenticated loopback port-squatter racing allocateLoopbackPort()'s bind/close window.
            const unauthResp = await fetchImpl(`${baseClean}/global/health`, {
              method: 'GET',
              redirect: 'error',
              headers: { accept: 'application/json' },
              signal: AbortSignal.timeout(500),
            });
            await unauthResp.body?.cancel().catch(() => {});
            if (unauthResp.status !== 401) {
              if (unauthResp.ok) {
                portConflict = true;
                break;
              }
              ready = false;
            } else {
              const h = await fetchImpl(`${baseClean}/global/health`, {
                method: 'GET',
                redirect: 'error',
                headers: { authorization: probeAuth, accept: 'application/json' },
                signal: AbortSignal.timeout(500),
              });
              ready = await isValidOpenCodeHealthResponse(h);
            }
          } catch {
            ready = false;
          }
          if (ready) {
            healthReady = true;
            break;
          }
          await new Promise<void>((r) => {
            const t = setTimeout(r, 100);
            unrefTimer(t);
          });
        }
        if (childExited || portConflict || !healthReady) return [];
      }
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': 'GoodVibes/4.1.0',
        'x-goodvibes-client': 'goodvibes',
      };
      if (password) {
        headers['authorization'] = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
      }
      for (const endpoint of ['/config/providers', '/provider']) {
        try {
          const res = await fetchImpl(`${baseClean}${endpoint}`, {
            method: 'GET',
            redirect: 'error',
            headers,
            signal: AbortSignal.timeout(5_000),
          });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            continue;
          }
          const rawJson = await readBoundedJsonStrict(res, MAX_RESPONSE_JSON_BYTES, 'OpenCode providers');
          const json = asRecord(rawJson);
          if (!json) continue;
          const providersRaw = json['providers'];
          if (!Array.isArray(providersRaw)) continue;
          const models: DriverModelInfo[] = [];
          for (const rawProv of providersRaw) {
            const prov = asRecord(rawProv);
            if (!prov) continue;
            const provId = typeof prov['id'] === 'string' && prov['id'].trim() ? prov['id'].trim() : 'opencode';
            const provModels = prov['models'];
            if (Array.isArray(provModels)) {
              for (const rawModel of provModels) {
                const m = asRecord(rawModel);
                const mId = typeof m?.['id'] === 'string' ? m['id'] : '';
                if (mId) {
                  const displayName = typeof m?.['name'] === 'string' ? m['name'] : mId;
                  models.push({ id: `${provId}/${mId}`, displayName, providerId: provId });
                }
              }
            } else {
              const modelsObj = asRecord(provModels);
              if (modelsObj) {
                for (const [mId, rawMeta] of Object.entries(modelsObj)) {
                  const meta = asRecord(rawMeta);
                  const displayName = typeof meta?.['name'] === 'string' ? meta['name'] : mId;
                  models.push({ id: `${provId}/${mId}`, displayName, providerId: provId });
                }
              }
            }
          }
          if (models.length > 0) return models;
        } catch {
          // Try next endpoint
        }
      }
      return [];
    } finally {
      probeStreamAbort.abort();
      if (ephemeralProc) {
        await stopChildGracefully(ephemeralProc, { graceMs: 250, forcedExitMs: 2_000 }).catch(() => {});
      }
    }
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    const effectiveParty = resolveEffectiveTurnInputParty(sessionOpts.turnInputParty, process.env);
    const effectiveSessionOpts: DriverSessionOptions =
      effectiveParty !== sessionOpts.turnInputParty
        ? { ...sessionOpts, turnInputParty: effectiveParty }
        : sessionOpts;
    const permPolicy = buildOpenCodePermissionRules(effectiveSessionOpts, process.env);
    const workspaceBinds = partitionWorkspaceBinds(
      sessionOpts.cwd,
      sessionOpts.additionalWorkspaceRoots,
      sessionOpts.readOnlyWorkspaceRoots,
      permPolicy.isReadOnly,
    );
    if (this.options.transport === 'acp' || (this.options.transport !== 'http' && !this.options.baseUrl && this.options.acpSpawnImpl)) {
      const acp = new AcpAgentDriver({
        id: 'opencode',
        displayName: this.displayName,
        command: [this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode', 'acp'],
        buildEnv: (hostEnv, partyEnv) =>
          buildOpenCodeAcpHarnessEnv(hostEnv, {
            OPENCODE_PERMISSION: permPolicy.controlledConfig.permission,
            OPENCODE_CONFIG_CONTENT: permPolicy.controlledConfig.configContent,
            ...partyEnv,
          }),
        spawnImpl: this.options.acpSpawnImpl,
        sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy,
        requireOsContainment: this.options.requireOsContainment,
        spawnContainedImpl: this.options.spawnContainedImpl,
        onContainmentFallback: this.options.onContainmentFallback,
      });
      return acp.startSession(effectiveSessionOpts);
    }

    const fetchImpl = this.options.fetchImpl ?? fetch;
    const password = this.options.password ?? randomBytes(24).toString('base64url');
    if (password.length < 16) {
      throw new Error('OpenCode server password must be at least 16 characters');
    }
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    let proc: ContainedProcessHandle | null = null;
    let pendingContainmentWarning: string | undefined;
    let childExitedCode: number | null = null;
    const childExitAbort = new AbortController();
    const procStreamAbort = new AbortController();
    const stderrRing = createStderrRingBuffer();
    let baseUrl = this.options.baseUrl ? assertLoopbackBaseUrl(this.options.baseUrl) : undefined;
    let baseClean = '';
    const encodedDirectoryHeader = encodeOpenCodeDirectoryHeader(sessionOpts.cwd);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: authHeader,
      'x-opencode-directory': encodedDirectoryHeader,
      'user-agent': 'GoodVibes/4.1.0',
      'x-goodvibes-client': 'goodvibes',
    };

    const assertChildAlive = (): void => {
      if (proc && childExitedCode !== null) {
        const tail = stderrRing.tail();
        throw new Error(`OpenCode server exited prematurely (code ${childExitedCode})${tail ? `: ${tail}` : ''}`);
      }
    };

    let remoteSessionId: string;
    let encodedRemoteSessionId: string;
    try {
      if (!baseUrl) {
        const bin = this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode';
        const port = await allocateLoopbackPort();
        baseUrl = `http://127.0.0.1:${port}`;
        const partyEnv = effectiveParty
          ? acpChildEnvironment(effectiveParty, {})
          : undefined;
        const env = buildOpenCodeHarnessEnv(process.env, password, {
          OPENCODE_PERMISSION: permPolicy.controlledConfig.permission,
          OPENCODE_CONFIG_CONTENT: permPolicy.controlledConfig.configContent,
          ...partyEnv,
        });
        const allowedSecretEnvKeys = collectAllowedSecretEnvKeys(env, [
          ...OPENCODE_ALLOWED_LLM_API_KEYS,
          'OPENCODE_SERVER_PASSWORD',
        ]);
        const binds = resolveHarnessSandboxBinds('opencode', { env });
        const mergedRoBinds = workspaceBinds.roRoots.length > 0
          ? [...new Set([...binds.extraRoBinds, ...workspaceBinds.roRoots])]
          : binds.extraRoBinds;
        const mergedRwBinds = workspaceBinds.rwRoots.length > 0
          ? [...new Set([...binds.extraRwBinds, ...workspaceBinds.rwRoots])]
          : binds.extraRwBinds;
        const requireOsContainment =
          typeof this.options.requireOsContainment === 'function'
            ? this.options.requireOsContainment()
            : this.options.requireOsContainment === true;
        const requestedSandboxPolicy = sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain';
        const effectiveSandboxPolicy: SpawnSandboxPolicy =
          requireOsContainment && requestedSandboxPolicy === 'host' ? 'contain' : requestedSandboxPolicy;
        const spawnContained = this.options.spawnContainedImpl ?? spawnContainedProcess;
        let fallbackNotified = false;
        const notifyFallback = (warning: string): void => {
          if (fallbackNotified) return;
          fallbackNotified = true;
          pendingContainmentWarning = warning;
          if (this.options.onContainmentFallback) {
            this.options.onContainmentFallback(warning);
          } else {
            console.warn(`[goodvibes:opencode] ${warning}`);
          }
        };
        proc = spawnContained([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
          cwd: sessionOpts.cwd,
          env,
          allowSecretEnvKeys: allowedSecretEnvKeys,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          sandboxPolicy: effectiveSandboxPolicy,
          boundary: requireOsContainment ? 'required' : 'host-allowed',
          isolateNetwork: false,
          ...(workspaceBinds.primaryReadOnly ? { readOnlyCwd: true } : {}),
          extraRoBinds: mergedRoBinds,
          extraRwBinds: mergedRwBinds,
          onContainmentFallback: notifyFallback,
        });
        if (proc.containmentStatus === 'unavailable' && proc.containmentWarning) {
          notifyFallback(proc.containmentWarning);
        }
        void proc.exited.then(
          (code) => {
            childExitedCode = code;
            childExitAbort.abort();
          },
          () => {
            childExitedCode = -1;
            childExitAbort.abort();
          },
        );
        void drainStream(proc.stdout, undefined, procStreamAbort.signal);
        void drainStream(proc.stderr, stderrRing, procStreamAbort.signal);
      }

      baseClean = assertLoopbackBaseUrl(baseUrl);
      // When we spawned `opencode serve`, poll GET /global/health with early child-exit detection before POST /session
      if (proc) {
        let healthy = false;
        let lastHealthErr: unknown;
        for (let i = 0; i < 30; i += 1) {
          assertChildAlive();
          try {
            // Probe unauthenticated first so we never send our Basic auth password to an
            // unauthenticated loopback port-squatter if the ephemeral port was raced after bind/close.
            const unauthResp = await fetchImpl(`${baseClean}/global/health`, {
              method: 'GET',
              redirect: 'error',
              headers: { accept: 'application/json', 'x-opencode-directory': encodedDirectoryHeader, 'user-agent': 'GoodVibes/4.1.0' },
              signal: AbortSignal.timeout(1_500),
            });
            await unauthResp.body?.cancel().catch(() => {});
            if (unauthResp.status !== 401) {
              if (unauthResp.ok) {
                throw new Error(
                  'OpenCode server /global/health did not require authentication (possible loopback port conflict)',
                );
              }
              throw new Error(`OpenCode server /global/health probe returned HTTP ${unauthResp.status} before auth challenge`);
            }
            const hResp = await fetchImpl(`${baseClean}/global/health`, {
              method: 'GET',
              redirect: 'error',
              headers: { authorization: authHeader, accept: 'application/json', 'x-opencode-directory': encodedDirectoryHeader, 'user-agent': 'GoodVibes/4.1.0' },
              signal: AbortSignal.timeout(1_500),
            });
            if (await isValidOpenCodeHealthResponse(hResp)) {
              healthy = true;
              break;
            }
          } catch (err) {
            lastHealthErr = err;
            if (
              err instanceof Error
              && err.message.includes('possible loopback port conflict')
            ) {
              throw err;
            }
          }
          await new Promise<void>((r) => {
            const t = setTimeout(r, 150);
            unrefTimer(t);
          });
        }
        assertChildAlive();
        if (!healthy) {
          throw lastHealthErr ?? new Error('OpenCode server failed /global/health readiness check');
        }
      }

      const createResp = await fetchImpl(`${baseClean}/session`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify({
          title: `GoodVibes ${sessionOpts.sessionId}`,
          permission: permPolicy.permission,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!createResp.ok) {
        await createResp.body?.cancel().catch(() => {});
        throw new Error(`OpenCode session create failed: HTTP ${createResp.status}`);
      }
      const rawCreated = await readBoundedJsonStrict(createResp, MAX_RESPONSE_JSON_BYTES, 'OpenCode session create');
      const createdRec = asRecord(rawCreated);
      if (!createdRec) {
        throw new Error('OpenCode session create returned a non-object JSON response');
      }
      const createdDataRec = asRecord(createdRec['data']);
      const rawCreatedId = createdRec['id'];
      if (rawCreatedId !== undefined && typeof rawCreatedId !== 'string') {
        throw new Error('OpenCode session create returned a non-string session id');
      }
      const rawDataId = createdDataRec?.['id'];
      if (rawDataId !== undefined && typeof rawDataId !== 'string') {
        throw new Error('OpenCode session create returned a non-string session id');
      }
      remoteSessionId = rawCreatedId ?? rawDataId ?? sessionOpts.sessionId;
      encodedRemoteSessionId = encodeSafePathSegment(remoteSessionId, 'sessionId');
    } catch (err) {
      procStreamAbort.abort();
      if (proc) {
        await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 3_000 });
        proc = null;
      }
      // NEVER swallow ContainmentUnavailableError or fail open past requireOsContainment!
      if (err instanceof ContainmentUnavailableError) {
        throw err;
      }
      // Automatic fallback to `opencode acp` when local `opencode serve` fails to boot (unless HTTP transport was explicitly requested)
      if (this.options.transport !== 'http' && !this.options.baseUrl && !this.options.fetchImpl) {
        const acp = new AcpAgentDriver({
          id: 'opencode',
          displayName: this.displayName,
          command: [this.options.binaryPath ?? resolveHarnessBinary('opencode') ?? 'opencode', 'acp'],
          buildEnv: (hostEnv, partyEnv) =>
            buildOpenCodeAcpHarnessEnv(hostEnv, {
              OPENCODE_PERMISSION: permPolicy.controlledConfig.permission,
              OPENCODE_CONFIG_CONTENT: permPolicy.controlledConfig.configContent,
              ...partyEnv,
            }),
          spawnImpl: this.options.acpSpawnImpl,
          sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy,
          requireOsContainment: this.options.requireOsContainment,
          spawnContainedImpl: this.options.spawnContainedImpl,
        });
        return acp.startSession(effectiveSessionOpts);
      }
      throw err;
    }

    let activeModel = sessionOpts.model;
    let completedTurns = 0;
    const handledPermissions = new Set<string>();

    const parseOpenCodeSseStream = async (
      body: ReadableStream<Uint8Array>,
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
      filterSessionId?: string,
      suppressDeltas?: () => boolean,
      approvalSignal?: AbortSignal,
      streamState?: OpenCodeSseStreamState,
      stopOnTerminal = true,
      byteBudget?: { totalBytes: number },
    ): Promise<{ readonly text: string; readonly sawTerminal: boolean; readonly truncated: boolean }> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let droppingOversizedLine = false;
      const budget = byteBudget ?? { totalBytes: 0 };
      let full = '';
      let sawTerminal = false;
      let outputTruncated = false;
      let shouldStop = false;
      const state: OpenCodeSseStreamState = streamState ?? {
        sawExplicitDelta: false,
        seenPartText: new Map<string, string>(),
        seenPartLen: new Map<string, number>(),
      };
      const seenPartLen = state.seenPartLen ?? new Map<string, number>();
      let cancelPromise: Promise<void> | null = null;
      const cancelReaderOnce = (): Promise<void> => {
        if (!cancelPromise) cancelPromise = reader.cancel().catch(() => {});
        return cancelPromise;
      };
      const onAbort = (): void => {
        void cancelReaderOnce();
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });

      const appendFull = (chunkText: string): void => {
        if (full.length + chunkText.length <= MAX_OPENCODE_OUTPUT_BYTES) {
          full += chunkText;
        } else if (!outputTruncated) {
          const rem = Math.max(0, MAX_OPENCODE_OUTPUT_BYTES - full.length);
          if (rem > 0) full += chunkText.slice(0, rem);
          outputTruncated = true;
        }
      };

      const asRec = (v: unknown): Record<string, unknown> | null =>
        v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      const firstString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string') return v;
        }
        return undefined;
      };
      const firstNonEmptyString = (...vals: readonly unknown[]): string | undefined => {
        for (const v of vals) {
          if (typeof v === 'string' && v.length > 0) return v;
        }
        return undefined;
      };
      const stringifySafeText = (v: unknown): string | undefined => {
        if (v === undefined || v === null) return undefined;
        if (typeof v === 'string') return v;
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        try {
          return JSON.stringify(v);
        } catch {
          return String(v);
        }
      };

      const safeInvokeCallback = (fn: () => void): void => {
        try {
          fn();
        } catch {
          /* isolate observer callback errors from OpenCode SSE stream */
        }
      };

      const processSseLine = (rawLine: string): void => {
        const line = rawLine.replace(/\r$/, '');
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let parsedRaw: unknown;
        try {
          parsedRaw = JSON.parse(payload);
        } catch {
          return;
        }
        const parsedObj = asRec(parsedRaw);
        if (!parsedObj) return;
        // Support OpenCode `/global/event` `{ payload: { type, properties } }` wrapper as well as direct `/event` envelopes
        const unwrapped = asRec(parsedObj['payload']) ?? parsedObj;
        const evType = firstString(unwrapped['type']);
        const propsRec = asRec(unwrapped['properties']);
        const partRec = asRec(propsRec?.['part']);
        const infoRec = asRec(propsRec?.['info']);
        const stateRec = asRec(partRec?.['state']);
        const toolRec = asRec(unwrapped['tool']);
        const permRec = asRec(unwrapped['permission']);

        const evSession = firstString(
          unwrapped['sessionId'],
          unwrapped['sessionID'],
          propsRec?.['sessionID'],
          propsRec?.['sessionId'],
          partRec?.['sessionID'],
          infoRec?.['sessionID'],
        );
        // Fail closed on shared /event bus: require exact matching sessionID
        if (filterSessionId && evSession !== filterSessionId) return;
        // Only `session.idle` signals session-level turn quiescence (never `message.completed`,
        // which fires mid-turn between assistant tool-call steps). On the background `/event`
        // bus (`stopOnTerminal === false`), keep listening until the POST completes so a stale
        // initial `session.idle` can never close the permission responder before the turn finishes.
        if (evType === 'session.idle') {
          sawTerminal = true;
          if (stopOnTerminal) {
            shouldStop = true;
          }
          return;
        }
        if (infoRec?.['role'] === 'user' || partRec?.['role'] === 'user') return;

        const propField = firstString(propsRec?.['field']);
        if (evType === 'message.part.delta' && propField && propField !== 'text') return;
        const explicitDelta = firstString(unwrapped['delta'], unwrapped['text'], propsRec?.['delta']) ?? '';
        let delta = explicitDelta;
        if (evType === 'message.part.delta' || explicitDelta.length > 0) {
          state.sawExplicitDelta = true;
        }
        if (partRec?.['type'] === 'text' && typeof partRec['text'] === 'string') {
          const partId = firstString(partRec['id']) ?? '__default__';
          const partDelta = updateOpenCodePartTextState(state, seenPartLen, partId, partRec['text'], Boolean(delta));
          if (!delta && partDelta) {
            delta = partDelta;
          }
        }
        if (delta && !suppressDeltas?.()) {
          appendFull(delta);
          safeInvokeCallback(() => {
            callbacks.onDelta(delta);
          });
        }
        if (partRec?.['type'] === 'tool') {
          const callId = firstNonEmptyString(partRec['callID'], partRec['id']);
          const toolName = firstNonEmptyString(partRec['tool']) ?? 'opencode_tool';
          const st = firstNonEmptyString(stateRec?.['status']) ?? 'running';
          if (callId) {
            if (st === 'completed' || st === 'done') {
              const rawOutput = stringifySafeText(stateRec?.['output']);
              const detail = rawOutput !== undefined ? redactLocalText(rawOutput).slice(0, 200) : undefined;
              safeInvokeCallback(() => {
                callbacks.onToolResult(callId, 'done', detail, undefined, openCodeToolOutput(toolName, stateRec, rawOutput, sessionOpts.cwd));
              });
            } else if (st === 'error' || st === 'failed') {
              const rawErr = stringifySafeText(stateRec?.['error']) ?? stringifySafeText(stateRec?.['output']) ?? 'Tool error';
              const errText = redactLocalText(rawErr).slice(0, 200);
              safeInvokeCallback(() => {
                callbacks.onToolResult(callId, 'error', errText, errText, { kind: 'text', text: rawErr });
              });
            } else {
              const rawTitle = firstNonEmptyString(stateRec?.['title']) ?? `OpenCode ${toolName}`;
              safeInvokeCallback(() => {
                callbacks.onToolCall({
                  callId,
                  toolName,
                  label: redactLocalText(rawTitle),
                  status: 'running',
                  startedAt: Date.now(),
                });
              });
            }
          }
        }
        if (toolRec) {
          const toolName = firstNonEmptyString(toolRec['name']);
          const callId = firstNonEmptyString(toolRec['id']) ?? (toolName ? `oc_${Date.now()}` : undefined);
          const rawDetail = stringifySafeText(toolRec['detail']);
          const redactedDetail = rawDetail !== undefined ? redactLocalText(rawDetail) : undefined;
          const toolStatus = firstString(toolRec['status']);
          if (callId && (toolStatus === 'done' || toolStatus === 'error')) {
            const errText = toolStatus === 'error'
              ? redactLocalText(stringifySafeText(toolRec['error']) ?? rawDetail ?? 'Tool error')
              : undefined;
            safeInvokeCallback(() => {
              callbacks.onToolResult(callId, toolStatus, redactedDetail, errText);
            });
          } else if (callId && toolName) {
            safeInvokeCallback(() => {
              callbacks.onToolCall({
                callId,
                toolName,
                label: `OpenCode ${toolName}`,
                status: 'running',
                startedAt: Date.now(),
              });
            });
          }
        }

        // Support real OpenCode `permission.updated` / `permission.asked` events AND legacy `ev.permission` envelopes
        const isPropPerm = evType === 'permission.updated' || evType === 'permission.asked';
        const permId = isPropPerm
          ? firstNonEmptyString(propsRec?.['id'], propsRec?.['permissionID'], propsRec?.['requestID'])
          : firstNonEmptyString(permRec?.['id']);
        if (permId && !handledPermissions.has(permId)) {
          if (handledPermissions.size >= MAX_HANDLED_PERMISSIONS) {
            const oldest = handledPermissions.values().next().value;
            if (oldest !== undefined) handledPermissions.delete(oldest);
          }
          handledPermissions.add(permId);
          const permSourceObj = isPropPerm ? (propsRec ?? {}) : (permRec ?? {});
          const rawToolField = isPropPerm
            ? firstNonEmptyString(propsRec?.['toolName'], propsRec?.['tool'])
            : firstNonEmptyString(permRec?.['toolName']);
          const rawPermTypeField = isPropPerm
            ? firstNonEmptyString(propsRec?.['permission'], propsRec?.['type'])
            : undefined;
          const permTokens = isPropPerm
            ? [propsRec?.['permission'], propsRec?.['type']]
                .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
                .map((v) => v.trim().toLowerCase())
            : [];
          const rawToolLower = (rawToolField ?? '').trim().toLowerCase();
          const isMcpTool =
            rawToolLower.startsWith('mcp__')
            || rawToolLower.startsWith('mcp:')
            || rawToolLower.startsWith('mcp/');
          const isPermissionsKind =
            permTokens.some((t) => t === 'external_directory' || t === 'permission' || t === 'permissions')
            || rawToolLower === 'external_directory'
            || rawToolLower === 'permissions';
          const isExplicitWriteType = permTokens.some((t) =>
            /^(?:edit|write|patch|delete|remove|move|rename|create|mkdir|apply_patch|file_write|file_edit|file_change|notebook_edit)$/.test(t),
          );
          const isExplicitNetworkType = permTokens.some((t) =>
            /^(?:fetch|webfetch|web_fetch|websearch|web_search|network|http|https)$/.test(t),
          );
          const OPENCODE_BUILTIN_SHELL_RE =
            /^(?:bash|sh|shell|exec|execute|command|terminal|run_command|execute_command|command[_-]?exec(?:ution)?)$/;
          // Evaluate `isPermissionsKind` and explicit write/network types BEFORE `isShellTool`,
          // and match built-in shell tools strictly (anchored allowlist, never `mcp__*` or arbitrary substrings).
          const isShellTool =
            !isPermissionsKind
            && !isExplicitWriteType
            && !isExplicitNetworkType
            && !isMcpTool
            && (
              (permTokens.length > 0 && permTokens.some((t) => OPENCODE_BUILTIN_SHELL_RE.test(t)))
              || (permTokens.length === 0 && OPENCODE_BUILTIN_SHELL_RE.test(rawToolLower))
            );
          // For `external_directory` / permission events, prefer `permission`/`type` as `toolName`
          // so content-search tool names (`grep`, `rg`) never cause `pattern`/`patterns` to be skipped.
          const permToolName = isPropPerm
            ? (
              isPermissionsKind
                ? (rawPermTypeField ?? rawToolField ?? 'external_directory')
                : (rawToolField ?? rawPermTypeField ?? 'opencode_action')
            )
            : (rawToolField ?? 'opencode_action');
          const lowerTool = permToolName.toLowerCase();
          const isReadOnlyTool = /^(?:read|read_file|glob|grep|ls|list|list_dir|find)$/.test(lowerTool);
          const isReadOnlyType = permTokens.length === 0 || permTokens.every((t) => /^(?:read|read_file|glob|grep|ls|list|list_dir|find)$/.test(t));
          const isReadOnly = !isPermissionsKind && isReadOnlyTool && isReadOnlyType;
          const isNetworkTool =
            !isPermissionsKind
            && !isExplicitWriteType
            && (
              isExplicitNetworkType
              || /^(?:fetch|webfetch|web_fetch|websearch|web_search)$/.test(rawToolLower)
            );
          const baseRiskClass: 'exec' | 'write' | 'network' | 'read' =
            isPermissionsKind || isExplicitWriteType
              ? 'write'
              : isShellTool
                ? 'exec'
                : isNetworkTool
                  ? 'network'
                  : isReadOnly
                    ? 'read'
                    : 'write';
          let patternUnverifiableReason: string | undefined;
          if (isPropPerm && propsRec) {
            if ('patterns' in propsRec && propsRec['patterns'] !== undefined) {
              if (!Array.isArray(propsRec['patterns'])) {
                patternUnverifiableReason = `Malformed non-array "patterns" in ${permToolName} permission payload`;
              } else {
                for (let pi = 0; pi < propsRec['patterns'].length; pi += 1) {
                  const entry = propsRec['patterns'][pi];
                  if (typeof entry !== 'string' || !entry.trim()) {
                    patternUnverifiableReason = `Malformed or empty "patterns[${pi}]" (${entry === null ? 'null' : typeof entry}) in ${permToolName} permission payload`;
                    break;
                  }
                }
              }
            }
            if (!patternUnverifiableReason && 'pattern' in propsRec && propsRec['pattern'] !== undefined) {
              if (typeof propsRec['pattern'] !== 'string' || !propsRec['pattern'].trim()) {
                patternUnverifiableReason = `Malformed or empty "pattern" (${propsRec['pattern'] === null ? 'null' : typeof propsRec['pattern']}) in ${permToolName} permission payload`;
              }
            }
          }
          const pluralPatterns = isPropPerm && Array.isArray(propsRec?.['patterns'])
            ? propsRec['patterns'].filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
            : [];
          const singularPattern = isPropPerm && typeof propsRec?.['pattern'] === 'string' && propsRec['pattern'].trim()
            ? propsRec['pattern'].trim()
            : undefined;
          const allPatterns: string[] = [];
          if (singularPattern) allPatterns.push(singularPattern);
          for (const pat of pluralPatterns) {
            if (!allPatterns.includes(pat)) allPatterns.push(pat);
          }
          // Pass each shell pattern as an independent entry in `rawInput.commands` AND join
          // display/primary command with `\n` (NEVER `&&`) so `#` comments or unclosed quotes
          // in one pattern can NEVER swallow subsequent patterns and blind policy shell AST rails.
          const patternCmd = isPropPerm && isShellTool && allPatterns.length > 0
            ? (allPatterns.length === 1 ? allPatterns[0] : allPatterns.join('\n'))
            : undefined;
          let effectivePermSourceObj: Record<string, unknown> = permSourceObj;
          if (isPropPerm && isShellTool && allPatterns.length > 0) {
            const existingCmds = permSourceObj['commands'];
            if (existingCmds === undefined) {
              effectivePermSourceObj = { ...permSourceObj, commands: [...allPatterns] };
            } else if (Array.isArray(existingCmds)) {
              effectivePermSourceObj = { ...permSourceObj, commands: [...existingCmds, ...allPatterns] };
            }
          }
          const shellPatternSet = new Set<string>(isShellTool ? allPatterns : []);
          const extracted = extractHarnessApprovalTargets({
            toolName: permToolName,
            riskClass: baseRiskClass,
            command: patternCmd,
            rawInput: effectivePermSourceObj,
          });
          const permCommand = extracted.primaryCommand;
          const unverifiableReason = patternUnverifiableReason ?? extracted.unverifiableReason;
          const permPaths: string[] = extracted.targetPaths.filter((p) => !isShellTool || !shellPatternSet.has(p));
          // For `permission.asked`/`permission.updated` non-shell events (and unconditionally for `external_directory`
          // / permissions kind), always include `pattern` / `patterns` as target paths so `reachesProductPastGate`
          // evaluates them even when paired with a content-search tool name like `grep`/`rg`.
          if ((isPropPerm && !isShellTool) || isPermissionsKind) {
            for (const pat of allPatterns) {
              if (!permPaths.includes(pat)) permPaths.push(pat);
            }
          }
          const permSummary = isPropPerm
            ? (firstNonEmptyString(propsRec?.['title']) ?? (permCommand ? `OpenCode ${permToolName}: ${permCommand}` : `OpenCode ${permToolName}`))
            : (firstNonEmptyString(permRec?.['summary']) ?? 'OpenCode permission request');
          // Preserve monotonic risk escalation: NEVER downgrade 'write'/'network'/'admin' to 'exec'
          // when a command field is also present, and always promote write-bearing payloads to 'write'.
          const carriesWritePayload = hasHarnessWritePayload(permSourceObj);
          const riskClass: RiskClass = resolveEffectiveHarnessRiskClass(
            baseRiskClass,
            extracted.commands.length > 0,
            carriesWritePayload,
          );
          const permAbortSignal = approvalSignal ?? signal;
          const approvalKind: 'command' | 'file-change' | 'permissions' | 'tool' =
            isPermissionsKind
              ? 'permissions'
              : riskClass === 'exec'
                ? 'command'
                : (riskClass === 'write' && (permPaths.length > 0 || carriesWritePayload))
                  ? 'file-change'
                  : 'tool';
          const approvalReq = {
            callId: permId,
            toolName: permToolName,
            riskClass,
            kind: approvalKind,
            summary: redactLocalText(permSummary).slice(0, 160),
            ...(permCommand ? { command: permCommand } : {}),
            ...(permPaths.length > 0 ? { targetPaths: permPaths } : {}),
            rawInput: extracted.normalizedRawInput ?? effectivePermSourceObj,
            ...(unverifiableReason ? { unverifiableReason } : {}),
            signal: permAbortSignal,
          };
          // Dispatch permission approval & response asynchronously so SSE `readLoop` NEVER stalls!
          void (async () => {
            // Always reply single-use `'once'` (never `'always'`) so GoodVibes PolicyGate evaluates
            // hard rails on every subsequent OpenCode call.
            let decision: 'once' | 'reject' = 'reject';
            const roDenyReason = evaluateReadOnlyWorkspaceRootDeny({
              readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots,
              workspaceRoot: sessionOpts.cwd,
              toolName: permToolName,
              riskClass,
              kind: approvalKind,
              targetPaths: permPaths,
              rawInput: approvalReq.rawInput,
              carriesWritePayload,
            });
            const hardDenyReadOnly =
              (permPolicy.isNonOwner && (riskClass !== 'read' || Boolean(unverifiableReason)))
              || (permPolicy.isPlan && ((riskClass !== 'read' && riskClass !== 'exec') || Boolean(unverifiableReason)))
              || Boolean(roDenyReason);
            if (!hardDenyReadOnly && !permAbortSignal.aborted && !closed) {
              try {
                if (callbacks.onApprovalDetailed) {
                  const res = await callbacks.onApprovalDetailed(approvalReq, permAbortSignal);
                  decision = res.approved ? 'once' : 'reject';
                } else {
                  const approved = await callbacks.onApproval(approvalReq, permAbortSignal);
                  decision = approved ? 'once' : 'reject';
                }
              } catch {
                decision = 'reject';
              }
            }
            // Fence post-await allow against turn completion/abort or session close
            if (permAbortSignal.aborted || closed) {
              decision = 'reject';
            }
            let encodedPermId: string;
            try {
              encodedPermId = encodeSafePathSegment(permId, 'permissionId');
            } catch {
              return;
            }
            await fetchImpl(`${baseClean}/session/${encodedRemoteSessionId}/permissions/${encodedPermId}`, {
              method: 'POST',
              redirect: 'error',
              headers,
              body: JSON.stringify({ response: decision }),
              signal: AbortSignal.timeout(OPENCODE_CONTROL_POST_TIMEOUT_MS),
            }).then((r) => r.body?.cancel().catch(() => {})).catch(() => {});
          })();
        }
      };

      const feedText = (decoded: string): void => {
        let offset = 0;
        while (offset < decoded.length && !signal.aborted && !shouldStop) {
          const nl = decoded.indexOf('\n', offset);
          if (droppingOversizedLine) {
            if (nl === -1) {
              offset = decoded.length;
              break;
            }
            droppingOversizedLine = false;
            offset = nl + 1;
            continue;
          }
          const segEnd = nl === -1 ? decoded.length : nl;
          const segLen = segEnd - offset;
          if (buf.length + segLen > MAX_SSE_BUFFER_BYTES) {
            // Unconditional per-line cap: drop any oversized line regardless of `\n` position in chunk
            buf = '';
            if (nl === -1) {
              droppingOversizedLine = true;
              offset = decoded.length;
            } else {
              offset = nl + 1;
            }
            continue;
          }
          if (nl === -1) {
            buf += decoded.slice(offset);
            offset = decoded.length;
          } else {
            const line = buf ? `${buf}${decoded.slice(offset, nl)}` : decoded.slice(offset, nl);
            buf = '';
            offset = nl + 1;
            processSseLine(line);
          }
        }
      };

      try {
        while (!signal.aborted && !shouldStop) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (readErr) {
            if (signal.aborted) break;
            throw readErr;
          }
          if (signal.aborted) break;
          if (chunk.done) {
            const tail = decoder.decode();
            if (tail) feedText(tail);
            if (!droppingOversizedLine && buf.length > 0 && !shouldStop) {
              if (buf.length <= MAX_SSE_BUFFER_BYTES) {
                processSseLine(buf);
              }
              buf = '';
            }
            break;
          }
          if (!chunk.value) continue;
          budget.totalBytes += chunk.value.byteLength;
          if (budget.totalBytes > MAX_SSE_STREAM_BYTES) {
            outputTruncated = true;
            break;
          }
          feedText(decoder.decode(chunk.value, { stream: true }));
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        await cancelReaderOnce();
        reader.releaseLock();
      }
      return { text: full, sawTerminal, truncated: outputTruncated };
    };

    let handoffPrefix = formatHandoffPrefix(sessionOpts);
    let turnInFlight = false;
    let activeTurnInterruptFn: (() => void) | null = null;
    let closed = false;
    const sessionAbort = new AbortController();
    let stopPromise: Promise<void> | null = null;
    let pendingAbort: Promise<void> | null = null;

    const triggerSessionAbort = (): Promise<void> => {
      if (childExitAbort.signal.aborted) return Promise.resolve();
      if (pendingAbort) return pendingAbort;
      const abortSignal = AbortSignal.any([
        AbortSignal.timeout(OPENCODE_CONTROL_POST_TIMEOUT_MS),
        childExitAbort.signal,
      ]);
      const p = fetchImpl(`${baseClean}/session/${encodedRemoteSessionId}/abort`, {
        method: 'POST',
        redirect: 'error',
        headers,
        signal: abortSignal,
      })
        .then((r) => r.body?.cancel().catch(() => {}))
        .catch(() => {})
        .finally(() => {
          if (pendingAbort === p) pendingAbort = null;
        });
      pendingAbort = p;
      return p;
    };

    const sessionUsageProber = async (): Promise<DriverUsageLimits | undefined> => {
      if (closed || childExitAbort.signal.aborted) return undefined;
      return probeOpenCodeUsageHttp({
        baseClean,
        fetchImpl,
        headers,
        sessionId: remoteSessionId,
      });
    };
    this.activeUsageProbers.add(sessionUsageProber);

    return {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (closed) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
        }
        if (turnInFlight) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" already has a turn in flight`);
        }
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        if (typeof sessionOpts.maxTurns === 'number' && sessionOpts.maxTurns > 0 && completedTurns >= sessionOpts.maxTurns) {
          throw new Error(`OpenCode session reached maxTurns limit (${sessionOpts.maxTurns})`);
        }
        if (pendingContainmentWarning) {
          const warnText = pendingContainmentWarning;
          pendingContainmentWarning = undefined;
          const warnCallId = `sandbox-warning-opencode-${Date.now()}`;
          const warnTs = Date.now();
          callbacks.onToolCall({
            callId: warnCallId,
            toolName: 'sandbox_warning',
            status: 'done',
            label: 'Unconfined launch (opencode): running without OS sandbox',
            detail: warnText,
            startedAt: warnTs,
            finishedAt: warnTs,
          });
          callbacks.onToolResult(warnCallId, 'done', warnText);
        }
        turnInFlight = true;
        if (pendingAbort) {
          await pendingAbort;
          if (closed) {
            turnInFlight = false;
            throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
          }
          if (signal.aborted) {
            turnInFlight = false;
            return { content: '', cancelled: true };
          }
        }
        const turnDoneAbort = new AbortController();
        const turnInterruptAbort = new AbortController();
        const eventStreamAbort = new AbortController();
        const turnTimeoutAbort = new AbortController();
        const effectiveTurnTimeoutMs = Math.max(5_000, this.options.turnTimeoutMs ?? DEFAULT_OPENCODE_TURN_TIMEOUT_MS);
        const turnTimeoutTimer = setTimeout(() => {
          turnTimeoutAbort.abort();
        }, effectiveTurnTimeoutMs);
        unrefTimer(turnTimeoutTimer);
        const combinedSignal = AbortSignal.any([
          signal,
          turnInterruptAbort.signal,
          sessionAbort.signal,
          childExitAbort.signal,
          turnTimeoutAbort.signal,
        ]);
        const onDirectInterrupt = (): void => {
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          turnInterruptAbort.abort();
        };
        activeTurnInterruptFn = onDirectInterrupt;
        const onOuterAbort = (): void => {
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          if (!childExitAbort.signal.aborted) {
            void triggerSessionAbort();
          }
        };
        if (combinedSignal.aborted) {
          onOuterAbort();
        } else {
          combinedSignal.addEventListener('abort', onOuterAbort, { once: true });
        }
        let streamedFromEventBus = '';
        let eventBusOutputTruncated = false;
        let postSseActive = false;
        let eventBusReadySettled = false;
        let resolveEventBusReady!: () => void;
        const eventBusReady = new Promise<void>((r) => {
          resolveEventBusReady = r;
        });
        let eventBusReadyTimer: ReturnType<typeof setTimeout> | null = null;
        const markEventBusReady = (): void => {
          if (eventBusReadySettled) return;
          eventBusReadySettled = true;
          if (eventBusReadyTimer) {
            clearTimeout(eventBusReadyTimer);
            eventBusReadyTimer = null;
          }
          resolveEventBusReady();
        };
        eventBusReadyTimer = setTimeout(markEventBusReady, 2_000);
        unrefTimer(eventBusReadyTimer);
        if (combinedSignal.aborted) {
          markEventBusReady();
        } else {
          combinedSignal.addEventListener('abort', markEventBusReady, { once: true });
        }
        const eventBusStreamState: {
          sawExplicitDelta: boolean;
          readonly seenPartText: Map<string, string>;
          readonly seenPartLen: Map<string, number>;
        } = {
          sawExplicitDelta: false,
          seenPartText: new Map<string, string>(),
          seenPartLen: new Map<string, number>(),
        };
        const eventBusBudget = { totalBytes: 0 };
        const startEventBus = async (): Promise<void> => {
          try {
            let attempt = 0;
            let consecutiveErrors = 0;
            while (
              !eventStreamAbort.signal.aborted
              && attempt < MAX_EVENT_BUS_RECONNECTS
              && consecutiveErrors < MAX_CONSECUTIVE_EVENT_ERRORS
              && eventBusBudget.totalBytes <= MAX_SSE_STREAM_BYTES
            ) {
              if (attempt > 0) {
                const backoffStep = Math.min(consecutiveErrors > 0 ? consecutiveErrors : attempt, 5);
                const delayMs = Math.min(1_000, 50 * (2 ** Math.max(0, backoffStep - 1)));
                await new Promise<void>((r) => {
                  const onSleepAbort = (): void => {
                    clearTimeout(t);
                    r();
                  };
                  const t = setTimeout(() => {
                    eventStreamAbort.signal.removeEventListener('abort', onSleepAbort);
                    r();
                  }, delayMs);
                  unrefTimer(t);
                  eventStreamAbort.signal.addEventListener('abort', onSleepAbort, { once: true });
                });
                if (eventStreamAbort.signal.aborted) return;
              }
              const currentAttempt = attempt;
              attempt += 1;
              try {
                const evResp = await fetchImpl(`${baseClean}/event`, {
                  method: 'GET',
                  redirect: 'error',
                  headers: {
                    authorization: authHeader,
                    accept: 'text/event-stream',
                    'x-opencode-directory': encodedDirectoryHeader,
                    'user-agent': 'GoodVibes/4.1.0',
                    'x-goodvibes-client': 'goodvibes',
                  },
                  signal: eventStreamAbort.signal,
                });
                if (currentAttempt === 0) markEventBusReady();
                if (evResp.ok && evResp.body && (evResp.headers.get('content-type') ?? '').includes('text/event-stream')) {
                  consecutiveErrors = 0;
                  const streamRes = await parseOpenCodeSseStream(
                    evResp.body,
                    callbacks,
                    eventStreamAbort.signal,
                    remoteSessionId,
                    () => postSseActive,
                    turnDoneAbort.signal,
                    eventBusStreamState,
                    false,
                    eventBusBudget,
                  );
                  if (streamRes.truncated) eventBusOutputTruncated = true;
                  if (streamRes.text) {
                    if (streamedFromEventBus.length + streamRes.text.length <= MAX_OPENCODE_OUTPUT_BYTES) {
                      streamedFromEventBus += streamRes.text;
                    } else {
                      const rem = Math.max(0, MAX_OPENCODE_OUTPUT_BYTES - streamedFromEventBus.length);
                      if (rem > 0) streamedFromEventBus += streamRes.text.slice(0, rem);
                      eventBusOutputTruncated = true;
                    }
                  }
                  if (eventStreamAbort.signal.aborted || eventBusBudget.totalBytes > MAX_SSE_STREAM_BYTES) {
                    return;
                  }
                  // Stream ended (EOF) while POST is still active — keep reconnecting up to cap so permission prompts never deadlock
                  continue;
                }
                await evResp.body?.cancel().catch(() => {});
                // Permanently unsupported /event endpoint (404/405/501) or auth rejection (401/403)
                if (
                  evResp.status === 404
                  || evResp.status === 405
                  || evResp.status === 501
                  || evResp.status === 401
                  || evResp.status === 403
                ) {
                  return;
                }
                // Transient non-200 (e.g. 502/503/504/429) or non-SSE glitch: reconnect with backoff
                consecutiveErrors += 1;
              } catch {
                if (currentAttempt === 0) markEventBusReady();
                if (eventStreamAbort.signal.aborted) return;
                consecutiveErrors += 1;
              }
            }
          } finally {
            markEventBusReady();
          }
        };
        const eventBusPromise = startEventBus();

        try {
          await eventBusReady;
          if (combinedSignal.aborted) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            if (turnTimeoutAbort.signal.aborted) {
              throw new Error(`OpenCode turn timed out after ${effectiveTurnTimeoutMs}ms`);
            }
            return { content: streamedFromEventBus, cancelled: true };
          }
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          const sanitizedMcpServerIds = permPolicy.isReadOnly
            ? []
            : sanitizeMcpServers(sessionOpts.mcpServers).map((s) => s.id);
          const appendSystem = buildConciseHarnessAppendPrompt({
            cwd: sessionOpts.cwd,
            ...(sanitizedMcpServerIds.length > 0
              ? { mcpServerIds: sanitizedMcpServerIds }
              : {}),
            ...(permPolicy.isReadOnly
              ? { extraNote: 'Read-only session: inspect files only; do not modify files or run mutating commands.' }
              : {}),
          });
          let resp: Response;
          try {
            resp = await fetchImpl(
              `${baseClean}/session/${encodedRemoteSessionId}/message`,
              {
                method: 'POST',
                redirect: 'error',
                headers,
                signal: combinedSignal,
                body: JSON.stringify({
                  parts: [{ type: 'text', text: effectivePrompt }],
                  system: appendSystem,
                  ...(permPolicy.isReadOnly ? { agent: 'plan' } : {}),
                  ...(activeModel ? { model: activeModel } : {}),
                }),
              },
            );
          } catch (err) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            if (turnTimeoutAbort.signal.aborted) {
              throw new Error(`OpenCode turn timed out after ${effectiveTurnTimeoutMs}ms`);
            }
            if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
            throw err;
          }
          const observedLimits = extractOpenCodeRateLimitHeaders(resp.headers, resp.status);
          if (observedLimits) {
            this.lastUsageLimits = observedLimits;
            try { callbacks.onUsageLimitsUpdate?.(observedLimits); } catch { /* isolate observer callback error */ }
          }
          if (!resp.ok) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            const errBody = await readBoundedTextStrict(resp, 8 * 1024, 'OpenCode error').catch(() => '');
            const detail = errBody ? redactLocalText(errBody).slice(0, 300) : '';
            const prefix = resp.status === 429 || isRateLimitOrQuotaError(detail)
              ? 'OpenCode rate/quota limit reached: '
              : '';
            throw new Error(`${prefix}OpenCode message failed: HTTP ${resp.status}${detail ? ` (${detail})` : ''}`);
          }
          const contentType = resp.headers.get('content-type') ?? '';
          if (contentType.includes('text/event-stream') && resp.body) {
            postSseActive = true;
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            let postAccum = '';
            let diverged = false;
            let prefixMatched = false;
            let truncatedPrefixMatched = false;
            const dedupCallbacks: DriverTurnCallbacks = {
              ...callbacks,
              onDelta(chunk) {
                if (!streamedFromEventBus || diverged || prefixMatched) {
                  callbacks.onDelta(chunk);
                  return;
                }
                if (truncatedPrefixMatched) {
                  return;
                }
                postAccum += chunk;
                if (streamedFromEventBus.startsWith(postAccum)) {
                  if (postAccum.length === streamedFromEventBus.length) {
                    if (eventBusOutputTruncated) {
                      truncatedPrefixMatched = true;
                    } else {
                      prefixMatched = true;
                    }
                    postAccum = '';
                  }
                  return;
                }
                if (postAccum.startsWith(streamedFromEventBus)) {
                  if (eventBusOutputTruncated) {
                    truncatedPrefixMatched = true;
                    postAccum = '';
                    return;
                  }
                  const tail = postAccum.slice(streamedFromEventBus.length);
                  prefixMatched = true;
                  postAccum = '';
                  if (tail) callbacks.onDelta(tail);
                  return;
                }
                diverged = true;
                const tail = postAccum;
                postAccum = '';
                if (tail) callbacks.onDelta(tail);
              },
            };
            let postRes: { readonly text: string; readonly sawTerminal: boolean; readonly truncated: boolean };
            try {
              postRes = await parseOpenCodeSseStream(resp.body, dedupCallbacks, turnDoneAbort.signal, undefined, undefined, turnDoneAbort.signal);
            } catch (err) {
              if (childExitAbort.signal.aborted) {
                assertChildAlive();
              }
              if (turnTimeoutAbort.signal.aborted) {
                throw new Error(`OpenCode turn timed out after ${effectiveTurnTimeoutMs}ms`);
              }
              if (combinedSignal.aborted) {
                return { content: streamedFromEventBus, cancelled: true };
              }
              throw err;
            }
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            if (turnTimeoutAbort.signal.aborted) {
              throw new Error(`OpenCode turn timed out after ${effectiveTurnTimeoutMs}ms`);
            }
            const full = postRes.text;
            const content = diverged
              ? `${streamedFromEventBus}${full}`
              : full.length >= streamedFromEventBus.length
                ? full
                : streamedFromEventBus;
            if (combinedSignal.aborted) {
              return { content, cancelled: true };
            }
            completedTurns += 1;
            return { content, cancelled: false };
          }
          let msgRec: Record<string, unknown>;
          try {
            const rawJson = await readBoundedJsonStrict(resp, MAX_RESPONSE_JSON_BYTES, 'OpenCode message');
            const parsedRec = asRecord(rawJson);
            if (!parsedRec) {
              throw new Error('OpenCode message returned a non-object JSON response');
            }
            msgRec = parsedRec;
          } catch (err) {
            eventStreamAbort.abort();
            await eventBusPromise.catch(() => {});
            if (childExitAbort.signal.aborted) {
              assertChildAlive();
            }
            if (turnTimeoutAbort.signal.aborted) {
              throw new Error(`OpenCode turn timed out after ${effectiveTurnTimeoutMs}ms`);
            }
            if (combinedSignal.aborted) return { content: streamedFromEventBus, cancelled: true };
            throw err;
          }
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          if (childExitAbort.signal.aborted) {
            assertChildAlive();
          }
          if (turnTimeoutAbort.signal.aborted) {
            throw new Error(`OpenCode turn timed out after ${effectiveTurnTimeoutMs}ms`);
          }
          if (combinedSignal.aborted) {
            return { content: streamedFromEventBus, cancelled: true };
          }
          completedTurns += 1;
          let usage: DriverTurnUsage | undefined;
          const infoRec = asRecord(msgRec['info']);
          const tokensRec = asRecord(infoRec?.['tokens']);
          const cacheRec = asRecord(tokensRec?.['cache']);
          const costNum = typeof infoRec?.['cost'] === 'number' && Number.isFinite(infoRec['cost']) ? infoRec['cost'] : undefined;
          if (tokensRec || costNum !== undefined) {
            usage = {
              inputTokens: typeof tokensRec?.['input'] === 'number' && Number.isFinite(tokensRec['input']) ? tokensRec['input'] : 0,
              outputTokens: typeof tokensRec?.['output'] === 'number' && Number.isFinite(tokensRec['output']) ? tokensRec['output'] : 0,
              ...(typeof cacheRec?.['read'] === 'number' && Number.isFinite(cacheRec['read']) ? { cacheReadTokens: cacheRec['read'] } : {}),
              ...(costNum !== undefined ? { costUsd: costNum } : {}),
            };
            try { callbacks.onUsage?.(usage); } catch { /* isolate observer callback error */ }
          }
          const rawParts = Array.isArray(msgRec['parts']) ? msgRec['parts'] : [];
          const partsText = rawParts
            .map((p) => {
              const pr = asRecord(p);
              return pr && pr['type'] === 'text' && typeof pr['text'] === 'string' ? pr['text'] : '';
            })
            .join('');
          const text = (typeof msgRec['text'] === 'string' && msgRec['text'].length > 0)
            ? msgRec['text']
            : partsText;
          if (text) {
            if (!streamedFromEventBus) {
              try { callbacks.onDelta(text); } catch { /* isolate observer callback error */ }
            } else if (!eventBusOutputTruncated && text.startsWith(streamedFromEventBus) && text.length > streamedFromEventBus.length) {
              try { callbacks.onDelta(text.slice(streamedFromEventBus.length)); } catch { /* isolate observer callback error */ }
            }
          }
          return { content: text || streamedFromEventBus, cancelled: combinedSignal.aborted, ...(usage ? { usage } : {}) };
        } finally {
          clearTimeout(turnTimeoutTimer);
          if (activeTurnInterruptFn === onDirectInterrupt) {
            activeTurnInterruptFn = null;
          }
          markEventBusReady();
          combinedSignal.removeEventListener('abort', markEventBusReady);
          turnDoneAbort.abort();
          eventStreamAbort.abort();
          combinedSignal.removeEventListener('abort', onOuterAbort);
          await eventBusPromise.catch(() => {});
          if (pendingAbort) {
            await pendingAbort;
          }
          turnInFlight = false;
        }
      },
      steer: async (prompt: string) => {
        if (closed || childExitAbort.signal.aborted) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is closed`);
        }
        if (pendingAbort) {
          throw new Error(`Cannot steer OpenCode session "${sessionOpts.sessionId}" while aborted turn is draining`);
        }
        if (!turnInFlight) {
          throw new Error(`Cannot steer OpenCode session "${sessionOpts.sessionId}": no active turn in flight`);
        }
        await steerOpenCodeSessionHttp({
          baseClean,
          encodedRemoteSessionId,
          sessionId: sessionOpts.sessionId,
          prompt,
          headers,
          fetchImpl,
          childExitSignal: childExitAbort.signal,
        });
      },
      rollback: async (turns: number): Promise<boolean> => {
        if (closed || childExitAbort.signal.aborted) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is closed`);
        }
        if (turnInFlight || pendingAbort) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" cannot roll back while a turn is in flight`);
        }
        if (!Number.isFinite(turns)) {
          throw new Error(`Invalid rollback turn count: ${turns}`);
        }
        const requested = Math.floor(turns);
        if (requested <= 0) return true;
        const ok = await rollbackOpenCodeSessionHttp({
          baseClean,
          encodedRemoteSessionId,
          sessionId: sessionOpts.sessionId,
          turns: requested,
          headers,
          fetchImpl,
          childExitSignal: childExitAbort.signal,
        });
        if (ok) {
          completedTurns = Math.max(0, completedTurns - requested);
        }
        return ok;
      },
      setModel: async (model: string) => {
        if (closed) {
          throw new Error(`OpenCode session "${sessionOpts.sessionId}" is already closed`);
        }
        activeModel = model;
      },
      interrupt: async () => {
        activeTurnInterruptFn?.();
        await triggerSessionAbort();
      },
      stop: async () => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          closed = true;
          this.activeUsageProbers.delete(sessionUsageProber);
          sessionAbort.abort();
          procStreamAbort.abort();
          if (proc) {
            const target = proc;
            proc = null;
            await stopChildGracefully(target, { graceMs: 250, forcedExitMs: 5_000 });
          }
        })();
        return stopPromise;
      },
    };
  }
}
