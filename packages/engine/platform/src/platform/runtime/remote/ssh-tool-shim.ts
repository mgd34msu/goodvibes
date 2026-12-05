/**
 * Multiplexed SSH Remote Tool Shim + Unified Node Auto-Discovery.
 *
 * Security boundary: 100% of API credentials, Jev judgment, the 2-pass permission
 * gate, memory stores, and session transcripts stay strictly LOCAL. Only approved
 * file/exec/PTY/MCP tool frames travel over SSH stdio to the remote target.
 *
 * All product process spawns (`ssh`, `tailscale`) stay strictly in this file so
 * `PRODUCT_PROGRAM_SPAWN_FILES` in `daemon-architecture-check.ts` remains minimal.
 */
import { isInvocationAdmitted } from '../../gate/execution-context.js';
import {
  buildSshToolShimRemoteCommand,
  createMultiplexedShimTransport,
  decodeShimFrame,
  decodeShimIncomingFrame,
  encodeShimFrame,
  parseSshTarget,
  sanitizeRemoteEnv,
  validatePtyOpenOptions,
  validateRemoteCwd,
  validateSshHost,
  validateSshPort,
  validateSshUser,
  type SshExecChunkNotification,
  type SshMcpExitNotification,
  type SshMcpMessageNotification,
  type SshMcpSpawnOptions,
  type SshPtyDataNotification,
  type SshPtyExitNotification,
  type SshPtyOpenOptions,
  type SshRemoteAuthorizationDecision,
  type SshRemoteMcpHandle,
  type SshRemotePtyHandle,
  type SshRemoteTarget,
  type SshSendRequestOptions,
  type SshShimControlMethod,
  type SshShimIncomingFrame,
  type SshShimMethod,
  type SshShimNotification,
  type SshShimToolName,
  type SshStdioStreamAdapter,
  type SshStdioTransport,
  type SshToolShimRequest,
  type SshToolShimResponse,
  type SshToolShimResult,
} from './ssh-shim-protocol.js';
import {
  collectDaemonRemoteDiscoverySources,
  discoverRemoteNodes,
  extractBackendPeerNodes,
  extractClusterRuntimeNodes,
  extractDistributedPeerNodes,
  parseSshConfigHosts,
  parseTailscaleStatusJson,
  type BackendPeerDiscoverySource,
  type ClusterDiscoveryNodeInput,
  type ClusterGroupRuntimeDiscoverySource,
  type ClusterPeerEndpointHint,
  type CollectedDaemonDiscoverySources,
  type DaemonPeerDiscoveryCaller,
  type DiscoveredRemoteNode,
  type DiscoverRemoteNodesOptions,
  type DistributedPeerDiscoverySource,
  type RemoteNodeDiscoverySource,
  type SshConfigHostEntry,
  type TailscalePeerEntry,
} from './ssh-remote-discovery.js';

export {
  buildSshToolShimRemoteCommand,
  collectDaemonRemoteDiscoverySources,
  createMultiplexedShimTransport,
  decodeShimFrame,
  decodeShimIncomingFrame,
  discoverRemoteNodes,
  encodeShimFrame,
  extractBackendPeerNodes,
  extractClusterRuntimeNodes,
  extractDistributedPeerNodes,
  parseSshConfigHosts,
  parseSshTarget,
  parseTailscaleStatusJson,
};
export type {
  BackendPeerDiscoverySource,
  ClusterDiscoveryNodeInput,
  ClusterGroupRuntimeDiscoverySource,
  ClusterPeerEndpointHint,
  CollectedDaemonDiscoverySources,
  DaemonPeerDiscoveryCaller,
  DiscoveredRemoteNode,
  DiscoverRemoteNodesOptions,
  DistributedPeerDiscoverySource,
  RemoteNodeDiscoverySource,
  SshConfigHostEntry,
  SshExecChunkNotification,
  SshMcpExitNotification,
  SshMcpMessageNotification,
  SshMcpSpawnOptions,
  SshPtyDataNotification,
  SshPtyExitNotification,
  SshPtyOpenOptions,
  SshRemoteAuthorizationDecision,
  SshRemoteMcpHandle,
  SshRemotePtyHandle,
  SshRemoteTarget,
  SshSendRequestOptions,
  SshShimControlMethod,
  SshShimIncomingFrame,
  SshShimMethod,
  SshShimNotification,
  SshShimToolName,
  SshStdioStreamAdapter,
  SshStdioTransport,
  SshToolShimRequest,
  SshToolShimResponse,
  SshToolShimResult,
  TailscalePeerEntry,
};

export interface SshRemoteToolInvokeOptions {
  readonly signal?: AbortSignal | undefined;
  readonly onChunk?: ((chunk: SshExecChunkNotification) => void) | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly stream?: boolean | undefined;
}

export interface SshRemoteToolInvokeResult {
  readonly ok: boolean;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  readonly truncated?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
}

export interface SshRemoteToolClientOptions {
  readonly target: SshRemoteTarget;
  /** Local gate authorizer called BEFORE every remote frame leaves this machine. */
  readonly authorize: (
    tool: SshShimToolName,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) =>
    | boolean
    | SshRemoteAuthorizationDecision
    | Promise<boolean | SshRemoteAuthorizationDecision>;
  /**
   * Transport hook sending a single framed JSON-RPC request over SSH stdio.
   * Optional when {@link transport} is supplied.
   */
  readonly sendFrame?: ((frame: string, signal?: AbortSignal) => Promise<string>) | undefined;
  /**
   * Full multiplexed stdio transport enabling streaming `exec/chunk` callbacks,
   * remote `cancel` RPCs, PTY allocation, and remote MCP stdio forwarding.
   */
  readonly transport?: SshStdioTransport | undefined;
}

export interface SshRemoteToolClient {
  readonly target: SshRemoteTarget;
  invoke(
    tool: SshShimToolName,
    params: Record<string, unknown>,
    signalOrOptions?: AbortSignal | SshRemoteToolInvokeOptions,
  ): Promise<SshRemoteToolInvokeResult>;
  cancel(targetId: string, signal?: AbortSignal): Promise<boolean>;
  openPty(options?: SshPtyOpenOptions, signal?: AbortSignal): Promise<SshRemotePtyHandle>;
  spawnMcp(options: SshMcpSpawnOptions, signal?: AbortSignal): Promise<SshRemoteMcpHandle>;
}

const ADMITTED_EXEC_ARGS = Symbol('goodvibes.ssh.admittedExecArgs');
const DEFAULT_MAX_EXEC_OUTPUT = 1024 * 1024;

type InternalAdmittedCarrier = {
  readonly [ADMITTED_EXEC_ARGS]?: Record<string, unknown> | undefined;
};

function isAlreadyAdmitted(
  tool: SshShimToolName,
  carrier: InternalAdmittedCarrier | undefined,
): boolean {
  const admittedArgs = carrier?.[ADMITTED_EXEC_ARGS];
  return admittedArgs !== undefined && isInvocationAdmitted(tool, admittedArgs);
}

function isAbortSignal(value: AbortSignal | SshRemoteToolInvokeOptions | undefined): value is AbortSignal {
  return value !== undefined && typeof (value as AbortSignal).aborted === 'boolean' && typeof (value as AbortSignal).addEventListener === 'function';
}

/**
 * Build a local-gate-enforced SSH remote tool client.
 * Every invocation checks `options.authorize(tool, params)` locally BEFORE any
 * JSON-RPC frame is transmitted over SSH; credentials never leave the local host.
 */
export function createSshRemoteToolClient(options: SshRemoteToolClientOptions): SshRemoteToolClient {
  const sendFrame = options.sendFrame ?? (options.transport ? (frame, signal) => options.transport!.sendFrame(frame, signal) : undefined);
  if (!sendFrame) {
    throw new Error('createSshRemoteToolClient requires either sendFrame or transport.');
  }
  const transport = options.transport;

  const authorizeOrThrow = async (
    tool: SshShimToolName,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<SshRemoteAuthorizationDecision> => {
    signal?.throwIfAborted();
    const rawDecision = await options.authorize(tool, params, signal);
    return typeof rawDecision === 'boolean' ? { allowed: rawDecision } : rawDecision;
  };

  let seq = 0;
  return {
    target: options.target,
    async invoke(tool, params, signalOrOptions) {
      const invokeOpts: SshRemoteToolInvokeOptions = isAbortSignal(signalOrOptions)
        ? { signal: signalOrOptions }
        : (signalOrOptions ?? {});
      const signal = invokeOpts.signal;
      const alreadyAdmitted = !isAbortSignal(signalOrOptions)
        && isAlreadyAdmitted(tool, signalOrOptions as InternalAdmittedCarrier | undefined);
      if (!alreadyAdmitted) {
        const decision = await authorizeOrThrow(tool, params, signal);
        if (!decision.allowed) {
          return {
            ok: false,
            error: decision.reason ?? `Remote ${tool} on ${options.target.host} was denied by the local permission gate.`,
          };
        }
      }
      signal?.throwIfAborted();
      const id = `ssh_${++seq}`;
      const remoteCwd = options.target.remoteCwd;
      const shouldInjectCwd =
        typeof remoteCwd === 'string'
        && remoteCwd.startsWith('/')
        && (params['cwd'] === undefined || params['cwd'] === null || params['cwd'] === '');

      const enrichedParams: Record<string, unknown> = {
        ...params,
        ...(shouldInjectCwd ? { cwd: remoteCwd } : {}),
        ...(tool === 'exec' && invokeOpts.maxOutputBytes !== undefined ? { max_output_bytes: invokeOpts.maxOutputBytes } : {}),
        ...(tool === 'exec' && invokeOpts.stream !== undefined ? { stream: invokeOpts.stream } : {}),
      };
      if (tool === 'exec') {
        if ('env' in enrichedParams) {
          const cleanedEnv = sanitizeRemoteEnv(
            enrichedParams['env'] as Readonly<Record<string, unknown>> | undefined,
          );
          if (cleanedEnv !== undefined) {
            enrichedParams['env'] = cleanedEnv;
          } else {
            delete enrichedParams['env'];
          }
        }
        if (Array.isArray(enrichedParams['commands'])) {
          enrichedParams['commands'] = enrichedParams['commands'].map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
            const rec = { ...(item as Record<string, unknown>) };
            if ('env' in rec) {
              const cleanedItemEnv = sanitizeRemoteEnv(
                rec['env'] as Readonly<Record<string, unknown>> | undefined,
              );
              if (cleanedItemEnv !== undefined) {
                rec['env'] = cleanedItemEnv;
              } else {
                delete rec['env'];
              }
            }
            return rec;
          });
        }
      }

      let reply: SshToolShimResponse;
      if (transport) {
        reply = await transport.sendRequest(tool, enrichedParams, {
          id,
          ...(signal !== undefined ? { signal } : {}),
          ...(invokeOpts.onChunk !== undefined ? { onChunk: invokeOpts.onChunk } : {}),
        });
      } else {
        const frame = encodeShimFrame({
          jsonrpc: '2.0',
          id,
          method: tool,
          params: enrichedParams,
        });
        const rawReply = await sendFrame(frame, signal);
        reply = decodeShimFrame(rawReply);
      }

      if (reply.error) {
        return { ok: false, error: reply.error.message };
      }
      const output = reply.result?.output ?? '';
      const exitCode = reply.result?.exitCode;
      const truncated = reply.result?.truncated;
      const cancelled = reply.result?.cancelled;
      if (typeof exitCode === 'number' && exitCode !== 0) {
        return {
          ok: false,
          output,
          ...(truncated ? { truncated: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          error: output.trim()
            ? `Remote ${tool} on ${options.target.host} exited with code ${exitCode}:\n${output}`
            : `Remote ${tool} on ${options.target.host} exited with code ${exitCode}.`,
        };
      }
      return {
        ok: true,
        output,
        ...(truncated ? { truncated: true } : {}),
        ...(cancelled ? { cancelled: true } : {}),
      };
    },
    async cancel(targetId: string, signal?: AbortSignal): Promise<boolean> {
      if (!transport) {
        throw new Error('Remote cancellation requires a multiplexed SSH stdio transport.');
      }
      return transport.cancel(targetId, signal);
    },
    async openPty(ptyOptions?: SshPtyOpenOptions, signal?: AbortSignal): Promise<SshRemotePtyHandle> {
      if (!transport) {
        throw new Error('Remote PTY allocation requires a multiplexed SSH stdio transport.');
      }
      validatePtyOpenOptions(ptyOptions);
      const remoteCwd = options.target.remoteCwd;
      const effectiveCwd = ptyOptions?.cwd ?? (typeof remoteCwd === 'string' && remoteCwd.startsWith('/') ? remoteCwd : undefined);
      const alreadyAdmitted = isAlreadyAdmitted('exec', ptyOptions as InternalAdmittedCarrier | undefined);
      if (!alreadyAdmitted) {
        const authParams: Record<string, unknown> = {
          command: ptyOptions?.command ?? (ptyOptions?.argv ? ptyOptions.argv.join(' ') : 'pty-shell'),
          ...(ptyOptions?.argv !== undefined ? { argv: [...ptyOptions.argv] } : {}),
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(ptyOptions?.env !== undefined ? { env: { ...ptyOptions.env } } : {}),
          pty: true,
        };
        const decision = await authorizeOrThrow('exec', authParams, signal);
        if (!decision.allowed) {
          throw new Error(decision.reason ?? `Remote PTY on ${options.target.host} was denied by the local permission gate.`);
        }
      }
      signal?.throwIfAborted();
      const cleanedEnv = sanitizeRemoteEnv(ptyOptions?.env);
      const { env: _rawEnv, ...restPtyOptions } = ptyOptions ?? {};
      return transport.openPty(
        {
          ...restPtyOptions,
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(cleanedEnv !== undefined ? { env: cleanedEnv } : {}),
        },
        signal,
      );
    },
    async spawnMcp(mcpOptions: SshMcpSpawnOptions, signal?: AbortSignal): Promise<SshRemoteMcpHandle> {
      if (!transport) {
        throw new Error('Remote MCP stdio forwarding requires a multiplexed SSH stdio transport.');
      }
      const remoteCwd = options.target.remoteCwd;
      const effectiveCwd = mcpOptions.cwd ?? (typeof remoteCwd === 'string' && remoteCwd.startsWith('/') ? remoteCwd : undefined);
      const authParams: Record<string, unknown> = {
        command: [mcpOptions.command, ...(mcpOptions.args ?? [])].join(' '),
        ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
        ...(mcpOptions.env !== undefined ? { env: { ...mcpOptions.env } } : {}),
        mcp: true,
      };
      const decision = await authorizeOrThrow('exec', authParams, signal);
      if (!decision.allowed) {
        throw new Error(decision.reason ?? `Remote MCP spawn on ${options.target.host} was denied by the local permission gate.`);
      }
      signal?.throwIfAborted();
      const cleanedEnv = sanitizeRemoteEnv(mcpOptions.env);
      const { env: _rawEnv, ...restMcpOptions } = mcpOptions;
      return transport.spawnMcp(
        {
          ...restMcpOptions,
          ...(effectiveCwd !== undefined ? { cwd: effectiveCwd } : {}),
          ...(cleanedEnv !== undefined ? { env: cleanedEnv } : {}),
        },
        signal,
      );
    },
  };
}

/**
 * Concrete persistent multiplexed SSH stdio transport that spawns `ssh -T` with
 * the zero-install remote JSON-RPC tool shim. Credentials stay strictly local.
 */
export function createSshStdioTransport(
  target: SshRemoteTarget,
  options: { readonly sshBinary?: string | undefined; readonly connectTimeoutSec?: number | undefined } = {},
): SshStdioTransport {
  const host = validateSshHost(target.host, target.host);
  const user = target.user !== undefined ? validateSshUser(target.user, target.user) : undefined;
  const port = target.port !== undefined ? validateSshPort(target.port, String(target.port)) : undefined;
  const remoteCwd = target.remoteCwd !== undefined ? validateRemoteCwd(target.remoteCwd, target.remoteCwd) : undefined;

  const sshBinary = options.sshBinary ?? 'ssh';
  const connectTimeout = Math.max(3, options.connectTimeoutSec ?? 15);
  const destination = user ? `${user}@${host}` : host;
  const argv: string[] = [
    sshBinary,
    '-T',
    '-o', 'BatchMode=yes',
    '-o', `ConnectTimeout=${connectTimeout}`,
  ];
  if (port !== undefined) {
    argv.push('-p', String(port));
  }
  argv.push('--', destination, buildSshToolShimRemoteCommand(remoteCwd));

  const proc = Bun.spawn(argv, {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });

  return createMultiplexedShimTransport({
    label: destination,
    stdin: proc.stdin,
    stdout: proc.stdout,
    stderr: proc.stderr,
    onClose: () => {
      try { proc.kill(); } catch { /* ignore */ }
    },
  });
}

/**
 * Best-effort local probe of `tailscale status --json` for {@link discoverRemoteNodes}.
 * Returns undefined when the Tailscale CLI is not installed or unavailable.
 */
export function readLocalTailscaleStatusJson(): string | undefined {
  try {
    const res = Bun.spawnSync(['tailscale', 'status', '--json'], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 3_000,
    });
    if (res.exitCode !== 0) return undefined;
    const text = new TextDecoder().decode(res.stdout).trim();
    return text || undefined;
  } catch {
    return undefined;
  }
}

function extractStringEnv(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') {
      out[k] = v;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function mergeStringEnvs(
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!base) return override;
  if (!override) return base;
  return { ...base, ...override };
}

function extractExecCommandString(rec: Record<string, unknown>): string | undefined {
  if (typeof rec['cmd'] === 'string' && rec['cmd'].trim().length > 0) return rec['cmd'];
  if (typeof rec['command'] === 'string' && rec['command'].trim().length > 0) return rec['command'];
  if (typeof rec['cmd_base64'] === 'string' && rec['cmd_base64'].length > 0) {
    const decoded = Buffer.from(rec['cmd_base64'], 'base64').toString('utf8');
    return decoded.trim().length > 0 ? decoded : undefined;
  }
  return undefined;
}

function extractNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function extractPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function hasInteractiveExecRequest(args: Record<string, unknown>): boolean {
  if (args['interactive'] === true) return true;
  if (Array.isArray(args['commands'])) {
    return args['commands'].some(
      (item) => item !== null && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>)['interactive'] === true,
    );
  }
  return false;
}

async function runRemotePtyCommand(
  client: SshRemoteToolClient,
  ptyInput: {
    readonly command?: string | undefined;
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string>> | undefined;
    readonly rows?: number | undefined;
    readonly cols?: number | undefined;
    readonly timeoutMs?: number | undefined;
    readonly maxOutputBytes?: number | undefined;
  },
  onProgress?: ((note?: string) => void) | undefined,
  signal?: AbortSignal | undefined,
  admittedExecArgs?: Record<string, unknown> | undefined,
): Promise<{
  readonly exitCode: number | null;
  readonly output: string;
  readonly cancelled: boolean;
  readonly timedOut: boolean;
  readonly truncated: boolean;
}> {
  if (typeof ptyInput.command !== 'string' || ptyInput.command.trim().length === 0) {
    throw new Error('Remote PTY exec requires a non-empty command string.');
  }
  const maxOutputBytes = ptyInput.maxOutputBytes !== undefined
    ? Math.max(64, Math.min(ptyInput.maxOutputBytes, DEFAULT_MAX_EXEC_OUTPUT))
    : DEFAULT_MAX_EXEC_OUTPUT;
  const timeoutSignal = ptyInput.timeoutMs !== undefined ? AbortSignal.timeout(ptyInput.timeoutMs) : undefined;
  const effectiveSignal = signal && timeoutSignal
    ? AbortSignal.any([signal, timeoutSignal])
    : (timeoutSignal ?? signal);

  const chunks: string[] = [];
  let accumulatedBytes = 0;
  let truncated = false;
  let settled = false;
  let resolveExit!: (exitCode: number | null) => void;
  const exitPromise = new Promise<number | null>((resolve) => {
    resolveExit = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
  });

  const openOpts: SshPtyOpenOptions & InternalAdmittedCarrier = {
    command: ptyInput.command,
    ...(ptyInput.cwd !== undefined ? { cwd: ptyInput.cwd } : {}),
    ...(ptyInput.env !== undefined ? { env: ptyInput.env } : {}),
    ...(ptyInput.rows !== undefined ? { rows: ptyInput.rows } : {}),
    ...(ptyInput.cols !== undefined ? { cols: ptyInput.cols } : {}),
    ...(admittedExecArgs !== undefined ? { [ADMITTED_EXEC_ARGS]: admittedExecArgs } : {}),
    onData: (chunk) => {
      if (truncated) return;
      const remaining = maxOutputBytes - accumulatedBytes;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      const chunkBytes = Buffer.from(chunk, 'utf8');
      if (chunkBytes.length <= remaining) {
        chunks.push(chunk);
        accumulatedBytes += chunkBytes.length;
        onProgress?.(chunk);
      } else {
        const kept = chunkBytes.subarray(0, remaining).toString('utf8');
        if (kept.length > 0) {
          chunks.push(kept);
          onProgress?.(kept);
        }
        accumulatedBytes = maxOutputBytes;
        truncated = true;
      }
    },
    onExit: (code) => {
      resolveExit(code);
    },
  };

  let handle: SshRemotePtyHandle | undefined;
  const onAbort = (): void => {
    if (handle) {
      void handle.close().catch(() => { /* best-effort */ });
    }
    resolveExit(null);
  };
  // Attach before openPty so intermediate removeEventListener() inside transport.sendRequest
  // never drops the listener count of AbortSignal.timeout() to zero.
  if (effectiveSignal && !effectiveSignal.aborted) {
    effectiveSignal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    handle = await client.openPty(openOpts, effectiveSignal);
    if (effectiveSignal?.aborted) {
      onAbort();
    }
    const exitCode = await exitPromise;
    const rawOutput = chunks.join('');
    const output = truncated
      ? `${rawOutput}\n[output truncated at ${maxOutputBytes} bytes]`
      : rawOutput;
    const timedOut = timeoutSignal?.aborted === true && signal?.aborted !== true;
    return {
      exitCode,
      output,
      cancelled: signal?.aborted === true,
      timedOut,
      truncated,
    };
  } finally {
    effectiveSignal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Override the core filesystem and shell tools (`read`, `write`, `edit`, `find`, `exec`)
 * on a local {@link ToolRegistry} so their execution routes through a local-gate-enforced
 * {@link createSshRemoteToolClient}. All credentials, permissions, and memory remain local.
 */
export function installSshToolOverrides(
  registry: {
    list(): readonly import('../../types/tools.js').Tool[];
    unregister(name: string): boolean;
    register(
      tool: import('../../types/tools.js').Tool,
      options?: import('../../tools/input-projection.js').ToolRegistrationOptions,
    ): void;
    registrationOptionsFor?(name: string): import('../../tools/input-projection.js').ToolRegistrationOptions | undefined;
  },
  client: SshRemoteToolClient,
  overrideOptions?: { readonly preserveRegistrationOptions?: boolean | undefined },
): readonly SshShimToolName[] {
  const toolNames: readonly SshShimToolName[] = ['read', 'write', 'edit', 'find', 'exec'];
  const existingByName = new Map(registry.list().map((tool) => [tool.definition.name, tool]));
  const installed: SshShimToolName[] = [];
  for (const name of toolNames) {
    const existing = existingByName.get(name);
    if (!existing) continue;
    const preserveOpts = overrideOptions?.preserveRegistrationOptions ?? (name !== 'read');
    const regOpts = preserveOpts ? registry.registrationOptionsFor?.(name) : undefined;
    registry.unregister(name);
    registry.register({
      definition: {
        ...existing.definition,
        description: `[SSH ${client.target.host}] ${existing.definition.description}`,
      },
      ...(existing.callReadsOnly ? { callReadsOnly: existing.callReadsOnly } : {}),
      async execute(args, options) {
        const callId = options?.callId ?? '';
        options?.assertCurrent?.(args);
        try {
          const onProgress = options?.onProgress;
          if (name === 'exec' && hasInteractiveExecRequest(args)) {
            const admittedExecArgs = isInvocationAdmitted('exec', args) ? args : undefined;
            const topCwd = extractNonEmptyString(args['working_dir']) ?? extractNonEmptyString(args['cwd']);
            const topEnv = extractStringEnv(args['env']);
            const topRows = extractPositiveInt(args['rows']);
            const topCols = extractPositiveInt(args['cols']);
            const topTimeoutMs = extractPositiveInt(args['timeout_ms']) ?? extractPositiveInt(args['timeoutMs']);
            const topMaxOutputBytes = extractPositiveInt(args['max_output_bytes']) ?? extractPositiveInt(args['maxOutputBytes']);
            const topInteractive = args['interactive'] === true;

            if (Array.isArray(args['commands']) && args['commands'].length > 0) {
              const outputs: string[] = [];
              let allOk = true;
              let firstError: string | undefined;
              let anyCancelled = false;
              const stopOnError = args['fail_fast'] === true || args['stop_on_error'] === true;

              for (const rawItem of args['commands']) {
                if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
                const item = rawItem as Record<string, unknown>;
                const cmdStr = extractExecCommandString(item);
                const itemCwd = extractNonEmptyString(item['working_dir']) ?? extractNonEmptyString(item['cwd']) ?? topCwd;
                const itemEnv = mergeStringEnvs(topEnv, extractStringEnv(item['env']));
                const itemRows = extractPositiveInt(item['rows']) ?? topRows;
                const itemCols = extractPositiveInt(item['cols']) ?? topCols;
                const itemTimeoutMs = extractPositiveInt(item['timeout_ms']) ?? extractPositiveInt(item['timeoutMs']) ?? topTimeoutMs;
                const itemMaxOutputBytes = extractPositiveInt(item['max_output_bytes']) ?? extractPositiveInt(item['maxOutputBytes']) ?? topMaxOutputBytes;
                const usePty = topInteractive || item['interactive'] === true;

                if (usePty) {
                  const ptyRes = await runRemotePtyCommand(
                    client,
                    {
                      ...(cmdStr !== undefined ? { command: cmdStr } : {}),
                      ...(itemCwd !== undefined ? { cwd: itemCwd } : {}),
                      ...(itemEnv !== undefined ? { env: itemEnv } : {}),
                      ...(itemRows !== undefined ? { rows: itemRows } : {}),
                      ...(itemCols !== undefined ? { cols: itemCols } : {}),
                      ...(itemTimeoutMs !== undefined ? { timeoutMs: itemTimeoutMs } : {}),
                      ...(itemMaxOutputBytes !== undefined ? { maxOutputBytes: itemMaxOutputBytes } : {}),
                    },
                    onProgress,
                    options?.signal,
                    admittedExecArgs,
                  );
                  if (ptyRes.output.length > 0) outputs.push(ptyRes.output);
                  if (ptyRes.cancelled) {
                    anyCancelled = true;
                    allOk = false;
                    firstError ??= `Remote PTY exec on ${client.target.host} was cancelled.`;
                    break;
                  }
                  if (ptyRes.timedOut) {
                    allOk = false;
                    firstError ??= `Remote PTY exec on ${client.target.host} timed out after ${itemTimeoutMs}ms.`;
                    if (stopOnError) break;
                    continue;
                  }
                  if (ptyRes.exitCode !== 0) {
                    allOk = false;
                    firstError ??= ptyRes.output.trim()
                      ? `Remote PTY exec on ${client.target.host} exited with code ${ptyRes.exitCode ?? 'unknown'}:\n${ptyRes.output}`
                      : `Remote PTY exec on ${client.target.host} exited with code ${ptyRes.exitCode ?? 'unknown'}.`;
                    if (stopOnError) break;
                  }
                } else {
                  const subParams: Record<string, unknown> = {
                    ...item,
                    ...(cmdStr !== undefined ? { command: cmdStr } : {}),
                    ...(itemCwd !== undefined ? { cwd: itemCwd } : {}),
                    ...(itemEnv !== undefined ? { env: itemEnv } : {}),
                    ...(itemTimeoutMs !== undefined ? { timeout_ms: itemTimeoutMs } : {}),
                  };
                  const subInvokeOpts: SshRemoteToolInvokeOptions & InternalAdmittedCarrier = {
                    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
                    ...(itemMaxOutputBytes !== undefined ? { maxOutputBytes: itemMaxOutputBytes } : {}),
                    ...(onProgress ? { onChunk: (chunk) => { onProgress(chunk.data); } } : {}),
                    ...(admittedExecArgs !== undefined ? { [ADMITTED_EXEC_ARGS]: admittedExecArgs } : {}),
                  };
                  const subRes = await client.invoke('exec', subParams, subInvokeOpts);
                  if (subRes.output && subRes.output.length > 0) outputs.push(subRes.output);
                  if (subRes.cancelled) {
                    anyCancelled = true;
                    allOk = false;
                    firstError ??= subRes.error ?? `SSH exec cancelled on ${client.target.host}.`;
                    break;
                  }
                  if (!subRes.ok) {
                    allOk = false;
                    firstError ??= subRes.error ?? `SSH exec failed on ${client.target.host}.`;
                    if (stopOnError) break;
                  }
                }
              }

              const combinedOutput = outputs.join('\n');
              return {
                callId,
                success: allOk,
                output: combinedOutput,
                pty: true,
                ...(anyCancelled ? { cancelled: true } : {}),
                ...(!allOk && firstError ? { error: firstError } : {}),
              };
            }

            const cmdStr = extractExecCommandString(args);
            const ptyRes = await runRemotePtyCommand(
              client,
              {
                ...(cmdStr !== undefined ? { command: cmdStr } : {}),
                ...(topCwd !== undefined ? { cwd: topCwd } : {}),
                ...(topEnv !== undefined ? { env: topEnv } : {}),
                ...(topRows !== undefined ? { rows: topRows } : {}),
                ...(topCols !== undefined ? { cols: topCols } : {}),
                ...(topTimeoutMs !== undefined ? { timeoutMs: topTimeoutMs } : {}),
                ...(topMaxOutputBytes !== undefined ? { maxOutputBytes: topMaxOutputBytes } : {}),
              },
              onProgress,
              options?.signal,
              admittedExecArgs,
            );
            if (ptyRes.cancelled) {
              return {
                callId,
                success: false,
                output: ptyRes.output,
                pty: true,
                cancelled: true,
                error: `Remote PTY exec on ${client.target.host} was cancelled.`,
              };
            }
            if (ptyRes.timedOut) {
              return {
                callId,
                success: false,
                output: ptyRes.output,
                pty: true,
                error: `Remote PTY exec on ${client.target.host} timed out after ${topTimeoutMs}ms.`,
              };
            }
            if (ptyRes.exitCode !== 0) {
              return {
                callId,
                success: false,
                output: ptyRes.output,
                pty: true,
                error: ptyRes.output.trim()
                  ? `Remote PTY exec on ${client.target.host} exited with code ${ptyRes.exitCode ?? 'unknown'}:\n${ptyRes.output}`
                  : `Remote PTY exec on ${client.target.host} exited with code ${ptyRes.exitCode ?? 'unknown'}.`,
              };
            }
            return {
              callId,
              success: true,
              output: ptyRes.output,
              pty: true,
            };
          }

          const res = await client.invoke(name, args, {
            ...(options?.signal !== undefined ? { signal: options.signal } : {}),
            ...(name === 'exec' && onProgress
              ? {
                  onChunk: (chunk) => {
                    onProgress(chunk.data);
                  },
                }
              : {}),
          });
          if (!res.ok) {
            return {
              callId,
              success: false,
              ...(res.output !== undefined && res.output.length > 0 ? { output: res.output } : {}),
              ...(res.cancelled ? { cancelled: true } : {}),
              error: res.error ?? `SSH ${name} failed on ${client.target.host}.`,
            };
          }
          return {
            callId,
            success: true,
            output: res.output ?? '',
          };
        } catch (error) {
          const cancelled = options?.signal?.aborted === true;
          return {
            callId,
            success: false,
            ...(cancelled ? { cancelled: true } : {}),
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    }, regOpts);
    installed.push(name);
  }
  return installed;
}
