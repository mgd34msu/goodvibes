import { isProxy } from 'node:util/types';
/**
 * AcpConnection, Per-subagent ACP connection.
 *
 * Spawns a child process via spawnContained and connects to it via ClientSideConnection
 * using ndJsonStream over stdio. Implements the ACP Client interface so the
 * subagent can request permissions and send session updates.
 */

// `@agentclientprotocol/sdk` is an optionalDependency: its values are taken
// off the awaited module in acp/optional-acp-library.ts at the point the connection is
// built, never imported at module init. The type import below is erased.
import { loadAcpLibrary } from './optional-acp-library.js';
import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import type {
  Client,
  Agent,
  SessionNotification,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from './protocol.js';
import type { SubagentInfo, SubagentResult, SubagentTask } from './protocol.js';
import {
  ACP_CHILD_FORCED_EXIT_MS,
  ACP_CHILD_GRACE_MS,
  ACP_HANDSHAKE_TIMEOUT_MS,
  messageChunkText,
  permissionOutcomeFor,
  readNdJsonMessages,
  wellFormedPermissionOptions,
  withTimeout,
} from './protocol.js';
import { drainStderrTail } from '../utils/stderr-tail.js';
import {
  HostedHarnessPausedError,
  isAntigravityBinaryPath,
  isHarnessPaused,
} from '../harnesses/routing.js';
import { OwnedScope, type CloseReport } from '../utils/owned-work.js';
import { admitExternalRequest, type ExternalPermissionHost, type ExternalOperationSource } from '../permissions/external-request.js';
import { AcpPermissionWire } from './permission-wire.js';
import { turnInputParty, withInputParty } from '../security/turn-input-party.js';
import { acpChildEnvironment } from './connection-party.js';
import { runnerCeilingRefusal } from './runner-ceiling.js';
import { logger } from '../utils/logger.js';
import { AcpError } from '../types/errors.js';
import { VERSION } from '../version.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import {
  emitAgentCancelled,
  emitAgentCompleted,
  emitAgentFailed,
  emitAgentStreamDelta,
} from '../runtime/emitters/index.js';
import { announceTransport, type TransportAnnouncement } from '../runtime/emitters/transport-announce.js';
import type { HookDispatcher } from '../hooks/index.js';
import { summarizeError } from '../utils/error-display.js';
import type { AgentUsage } from '../../events/agents.js';
import { spawnContained } from '../runtime/sandbox/contained-spawn.js';
import { sanitizeHarnessEnvironment } from '../harnesses/env.js';

/** Most streamed text kept as the run's `output`; beyond it the text is cut and says so. */
const OUTPUT_CAP_CHARS = 64_000;

/** Shape of the (experimental/unstable) ACP `PromptResponse.usage` field. */
interface AcpPromptUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens?: number | null;
  cachedWriteTokens?: number | null;
}

/**
 * Map the ACP prompt response's usage field (`cachedReadTokens`/`cachedWriteTokens`,
 * ACP protocol naming) onto the platform's `AgentUsage` shape (`cacheReadTokens`/
 * `cacheWriteTokens`). Exported for unit testing without spawning a real
 * ACP subprocess.
 */
export function mapAcpUsage(usage: AcpPromptUsage | null | undefined): AgentUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedReadTokens != null ? { cacheReadTokens: usage.cachedReadTokens } : {}),
    ...(usage.cachedWriteTokens != null ? { cacheWriteTokens: usage.cachedWriteTokens } : {}),
  };
}

/** What a subagent connection is wired to besides its task and command. */
export interface AcpConnectionOptions {
  readonly runtimeBus?: RuntimeEventBus | null | undefined;
  readonly hookDispatcher?: Pick<HookDispatcher, 'fire'> | null | undefined;
  /** The owner of the child's permission asks; without one every ask is refused. */
  readonly permissionHost?: ExternalPermissionHost | undefined;
  /** The original goal the asks are judged against. */
  readonly operation?: ExternalOperationSource | undefined;
  /** Bound on the initialize and session/new handshake. */
  readonly handshakeTimeoutMs?: number | undefined;
}

/**
 * AcpConnection manages the lifecycle of a single subagent child process.
 *
 * Lifecycle:
 *   1. Construct with spawn params
 *   2. Call run(), spawns child, performs ACP handshake, starts a session
 *   3. Resolves with SubagentResult when the subagent completes or is cancelled
 *   4. Call cancel() to abort
 */
export class AcpConnection {
  public readonly id: string;
  private info: SubagentInfo;
  private spawnCmd: string[];
  private readonly lifetime = new AbortController();
  private permissionWire: AcpPermissionWire | undefined;
  private runtimeBus: RuntimeEventBus | null;
  private conn: ClientSideConnection | null = null;
  private sessionId: string | null = null;
  private childProcess: Bun.Subprocess | null = null;
  private toolCallsMade = 0;
  /** Tail of the streamed text, for progress display only. */
  private lastProgressText = '';
  /** The streamed text kept for the final `output`, up to OUTPUT_CAP_CHARS. */
  private outputText = '';
  private outputTruncated = false;
  private stderr: { tail(): string } | null = null;
  private transportClosed = false;
  private stopping: Promise<CloseReport> | null = null;
  /** Owns the child from its spawn until its exit is observed: SIGTERM, 250 ms, SIGKILL, 5 s. */
  readonly #scope: OwnedScope;
  private readonly hookDispatcher: Pick<HookDispatcher, 'fire'> | null;
  private readonly permissionHost: ExternalPermissionHost | undefined;
  private readonly operation: ExternalOperationSource | undefined;
  private readonly handshakeTimeoutMs: number;

  constructor(
    id: string,
    private task: SubagentTask,
    spawnCmd: string[],
    options: AcpConnectionOptions = {},
  ) {
    this.id = id;
    this.task = { ...task, tools: [...task.tools], ...(task.writeScope ? { writeScope: [...task.writeScope] } : {}) };
    this.spawnCmd = [...spawnCmd];
    this.runtimeBus = options.runtimeBus ?? null;
    this.hookDispatcher = options.hookDispatcher ?? null;
    this.permissionHost = options.permissionHost;
    this.operation = options.operation;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? ACP_HANDSHAKE_TIMEOUT_MS;
    this.#scope = new OwnedScope(`ACP subagent ${id}`, { stopDeadlineMs: ACP_CHILD_GRACE_MS, killGraceMs: ACP_CHILD_FORCED_EXIT_MS });
    this.info = {
      id,
      task: task.description,
      status: 'running',
      startedAt: Date.now(),
    };
  }

  /** Current info snapshot. */
  getInfo(): SubagentInfo {
    return { ...this.info };
  }

  /**
   * Spawn the child process, perform the ACP handshake, and run the prompt.
   * Resolves with SubagentResult when the subagent completes or errors, once
   * the child's exit has been observed. A child that could not be stopped
   * stays owned and is named in the result, which then never reads as success.
   */
  async run(): Promise<SubagentResult> {
    const result = await this.runSession();
    const report = await this.cleanup();
    if (report.stillRunning.length === 0) return result;
    const names = report.stillRunning.map(entry => entry.pid !== undefined ? `pid ${entry.pid}` : entry.label).join(', ');
    return {
      ...result,
      success: false,
      output: `${result.output}\n\nThe subagent process (${names}) did not exit after SIGTERM and SIGKILL; it may still be running.`,
    };
  }

  private async runSession(): Promise<SubagentResult> {
    const startedAt = this.info.startedAt;

    try {
      this.lifetime.signal.throwIfAborted();
      this.transportClosed = false;
      this.emitTransportInitializing();

      // 0. Resolve the ACP SDK. Inside the try, so an install without the
      //    optional package fails this subagent run with a message naming it
      //    rather than preventing the process from starting.
      const { ClientSideConnection } = await loadAcpLibrary();
      this.lifetime.signal.throwIfAborted();

      // 1. Spawn child process with piped stdio
      // A runner started for someone else: the owner's own program (`goodvibes acp`) reads that from its environment,
      // so its session's agent is that caller's input, never the owner's turn (acp/connection-party.ts).
      if (isHarnessPaused('antigravity') && isAntigravityBinaryPath(this.spawnCmd[0])) {
        throw new HostedHarnessPausedError('antigravity');
      }
      const baseEnv = sanitizeHarnessEnvironment('acp', process.env);
      const childEnv = acpChildEnvironment(this.task.inputParty ?? turnInputParty(), baseEnv);
      const cwd = this.task.workingDirectory || process.cwd();
      const spawned = spawnContained({
        argv: this.spawnCmd,
        // In the runner's project folder, never the folder the starting process runs in.
        cwd,
        env: childEnv ?? baseEnv,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        origin: 'plugin',
        sandboxPolicy: 'host',
        containment: {
          boundary: 'host-allowed',
          network: 'on',
          writable: [cwd],
          reason: `configured ACP subagent ${this.id}`,
        },
      }).child;
      this.childProcess = spawned;
      // A cancel that already closed the scope kills it here and the run fails as cancelled.
      this.#scope.child(`ACP subagent ${this.id}`, { pid: spawned.pid, kill: signal => spawned.kill(signal), exited: spawned.exited });
      this.stderr = drainStderrTail(this.childProcess.stderr);

      // 2. Wire the child's stdio. The permission wire is the one serialiser of
      // what is sent (it holds an approved answer until its bytes go out); the
      // child's stdout is read as one JSON message per line.
      if (!this.childProcess.stdin) {
        throw new AcpError('ACP subprocess stdin not available, was it spawned with stdin: "pipe"?');
      }
      const bunStdin = this.childProcess.stdin as import('bun').FileSink;
      // Bun's piped stdout is ReadableStream-shaped at runtime.
      const stdout = readNdJsonMessages(this.childProcess.stdout as unknown as ReadableStream<Uint8Array>);

      const ownedChild = this.childProcess;
      // An ask belongs to the session and child that were live when it arrived;
      // config, deadline and the original goal are the admission's to check.
      this.permissionWire = new AcpPermissionWire(() => {
        const sessionId = this.sessionId;
        return { assertCurrent: () => {
          this.lifetime.signal.throwIfAborted();
          if (!sessionId || this.sessionId !== sessionId || this.childProcess !== ownedChild) throw new Error('the subagent session that raised this ask has ended');
        }, close: () => {} };
      }, (reason) => { if (!this.lifetime.signal.aborted) this.refuse(reason); });
      const wire = this.permissionWire;
      type WireMessage = typeof stdout extends ReadableStream<infer Message> ? Message : never;
      const readable = stdout.pipeThrough(new TransformStream<WireMessage, WireMessage>({ transform(message, controller) {
        wire.observe(message); controller.enqueue(message);
      } }));
      const writable = new WritableStream<WireMessage>({
        write(message) { wire.write(message, bytes => { bunStdin.write(bytes); }); },
        close() { bunStdin.end(); }, abort() { bunStdin.end(); },
      });

      // 3. Build the Client implementation that handles agent callbacks
      const clientImpl: Client = this.buildClientImpl();

      // 4. Create the ClientSideConnection (TUI = ACP client, child = ACP agent)
      this.conn = new ClientSideConnection((_agent: Agent) => clientImpl, { readable, writable });

      // 5. ACP handshake: initialize (protocolVersion is a number)
      this.emitTransportAuthenticating();
      await withTimeout(this.conn.initialize({
        protocolVersion: 1,
        clientInfo: { name: 'goodvibes-platform', version: VERSION },
        clientCapabilities: {},
      }), this.handshakeTimeoutMs, 'ACP initialize');

      this.lifetime.signal.throwIfAborted();

      // 6. Create a session (cwd is required, mcpServers is required)
      const sessionResp = await withTimeout<{ readonly sessionId: string }>(this.conn.newSession({
        cwd: this.task.workingDirectory,
        mcpServers: [],
      }), this.handshakeTimeoutMs, 'ACP session/new');
      this.lifetime.signal.throwIfAborted();
      this.sessionId = sessionResp.sessionId;
      this.emitTransportConnected();
      this.emitTransportSyncing();

      // 7. Send the prompt (uses 'prompt' field with ContentBlock array)
      const promptResp = await this.conn.prompt({
        sessionId: this.sessionId,
        prompt: [
          {
            type: 'text' as const,
            text: this.buildPromptText(),
          },
        ],
      });

      this.lifetime.signal.throwIfAborted();
      // Only `end_turn` is finished work: a refusal, a token or turn limit or a
      // cancel left the task incomplete, and the parent must not read it as done.
      const finished = promptResp.stopReason === 'end_turn';
      const streamed = this.outputText + (this.outputTruncated ? `\n[output truncated at ${OUTPUT_CAP_CHARS} characters]` : '');
      const output = finished
        ? streamed || `Completed with stop reason: ${promptResp.stopReason}`
        : `Stopped before finishing (stop reason: ${promptResp.stopReason})${streamed ? `:\n${streamed}` : '.'}`;
      const result: SubagentResult = {
        id: this.id,
        success: finished,
        output,
        toolCallsMade: this.toolCallsMade,
        duration: Date.now() - startedAt,
      };

      // The first terminal outcome wins: a cancel that already settled this run
      // is not overwritten, and no second terminal event is emitted.
      const cancelledByChild = promptResp.stopReason === 'cancelled';
      if (!this.settle(finished ? 'complete' : cancelledByChild ? 'cancelled' : 'error')) return result;
      if (this.runtimeBus) {
        if (finished) {
          emitAgentCompleted(this.runtimeBus, this.emitterContext(), {
            agentId: this.id,
            durationMs: result.duration,
            output: result.output,
            toolCallsMade: result.toolCallsMade,
            usage: mapAcpUsage(promptResp.usage),
          });
        } else if (cancelledByChild) {
          emitAgentCancelled(this.runtimeBus, this.emitterContext(), {
            agentId: this.id,
            reason: 'ACP agent ended the prompt as cancelled',
          });
        } else {
          emitAgentFailed(this.runtimeBus, this.emitterContext(), {
            agentId: this.id,
            error: result.output,
            durationMs: result.duration,
          });
        }
      }
      this.emitTransportDisconnected(finished ? 'ACP session completed' : `ACP session stopped (${promptResp.stopReason})`, false);
      return result;
    } catch (err) {
      const cause = err instanceof Error ? err : new Error(summarizeError(err));
      const stderrTail = this.stderr?.tail();
      const error = stderrTail ? new Error(`${cause.message} (agent stderr: ${stderrTail})`) : cause;
      const failureResult = {
        id: this.id,
        success: false,
        output: error.message,
        toolCallsMade: this.toolCallsMade,
        duration: Date.now() - startedAt,
      };
      if (!this.settle('error')) return failureResult;
      if (this.runtimeBus) {
        emitAgentFailed(this.runtimeBus, this.emitterContext(), {
          agentId: this.id,
          error: error.message,
          durationMs: Date.now() - startedAt,
        });
      }
      this.emitTransportTerminalFailure(error.message);
      return failureResult;
    }
  }

  /** Cancel the running subagent. */
  async cancel(): Promise<void> {
    // Aborting the lifetime makes a parked run() throw; claim the outcome first
    // so that throw reads as this cancel, not as a separate failure.
    const won = this.settle('cancelled');
    this.lifetime.abort();
    this.permissionWire?.close();
    if (this.conn && this.sessionId) {
      try {
        await this.conn.cancel({ sessionId: this.sessionId });
      } catch (err) {
        // If protocol cancel fails, still kill the child process.
        logger.error('AcpConnection.cancel: failed to send cancel to subagent', { id: this.id, err: summarizeError(err) });
      }
    }
    if (won) {
      if (this.runtimeBus) {
        emitAgentCancelled(this.runtimeBus, this.emitterContext(), {
          agentId: this.id,
          reason: 'ACP session cancelled',
        });
      }
      this.emitTransportDisconnected('ACP session cancelled', false);
    }
    // Cancelled means the child has exited: a subagent still writing files
    // after its parent moved on is the thing this wait rules out.
    await this.cleanup();
  }

  /** Record a terminal status unless one is already recorded. Returns whether this call set it. */
  private settle(status: 'complete' | 'error' | 'cancelled'): boolean {
    if (this.info.status === 'complete' || this.info.status === 'error' || this.info.status === 'cancelled') return false;
    this.info.status = status;
    return true;
  }

  private emitterContext(): import('../runtime/emitters/index.js').EmitterContext {
    return {
      sessionId: this.task.sessionId ?? 'acp-connection',
      traceId: `acp-connection:${this.id}`,
      source: 'acp-connection',
    };
  }

  private transportId(): string {
    return `acp:${this.id}`;
  }

  private transportEndpoint(): string {
    return `stdio://subagent/${this.id}`;
  }

  private emitTransportInitializing(): void {
    this.announceTransport({ step: 'initializing', payload: { transportId: this.transportId(), protocol: 'acp-stdio' } });
  }

  private emitTransportAuthenticating(): void {
    this.announceTransport({ step: 'authenticating', payload: { transportId: this.transportId() } });
  }

  private emitTransportConnected(): void {
    this.announceTransport({ step: 'connected', payload: { transportId: this.transportId(), endpoint: this.transportEndpoint() } });
  }

  private emitTransportSyncing(): void {
    this.announceTransport({ step: 'syncing', payload: { transportId: this.transportId() } });
  }

  /** A terminal step is announced once. */
  private emitTransportDisconnected(reason: string, willRetry: boolean): void {
    if (this.transportClosed) return;
    this.transportClosed = true;
    this.announceTransport({ step: 'disconnected', payload: { transportId: this.transportId(), reason, willRetry } });
  }

  private emitTransportTerminalFailure(error: string): void {
    if (this.transportClosed) return;
    this.transportClosed = true;
    this.announceTransport({ step: 'failed', payload: { transportId: this.transportId(), error } });
  }

  private announceTransport(announcement: TransportAnnouncement): void {
    announceTransport(this.runtimeBus, this.hookDispatcher, this.emitterContext(), announcement, (specific, error) => {
      logger.warn('AcpConnection transport hook failed', { id: this.id, specific, error: summarizeError(error) });
    });
  }

  /** Revoke the run's authority and stop the child; every caller shares one stop and its report. */
  private cleanup(): Promise<CloseReport> {
    this.lifetime.abort();
    this.permissionWire?.close();
    this.stopping ??= this.#scope.close('the subagent run ended').then(report => {
      if (report.stillRunning.length > 0) logger.error('AcpConnection: the subagent process could not be stopped', { id: this.id, stillRunning: report.stillRunning });
      return report;
    });
    this.childProcess = null;
    this.conn = null;
    this.sessionId = null;
    return this.stopping;
  }

  /** Why an ask was refused without a decision on its merits: logged once and kept on the run's info. */
  private refuse(reason: string): RequestPermissionResponse {
    this.noteRefusal(reason);
    return { outcome: { outcome: 'cancelled' } };
  }

  private noteRefusal(reason: string): void {
    this.info.lastRefusal = { at: Date.now(), reason };
    logger.warn('AcpConnection: permission ask refused', { id: this.id, reason });
  }

  private buildClientImpl(): Client {
    return {
      /** same recorded autonomous owner and final wire fence as host ACP. */
      requestPermission: async (params: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
        const cancelled: RequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
        let binding: ReturnType<AcpPermissionWire['binding']> = undefined;
        let admission: Awaited<ReturnType<typeof admitExternalRequest>> | undefined;
        let deferred = false;
        /** The options of a well-formed ask: a refusal then goes back as the runner's own reject option. */
        let offered: RequestPermissionRequest['options'] | undefined;
        try {
          if (isProxy(params)) return this.refuse('the permission ask could not be read');
          const call = Object.getOwnPropertyDescriptor(params, 'toolCall')?.value as unknown;
          if (isProxy(call)) return this.refuse('the permission ask could not be read');
          const id = call && typeof call === 'object' ? Object.getOwnPropertyDescriptor(call, 'toolCallId')?.value as unknown : undefined;
          if (typeof id !== 'string') return this.refuse('the permission ask has no tool call id');
          binding = this.permissionWire?.binding(id);
          binding?.bindTerminal(cancelled);
          if (this.lifetime.signal.aborted) return cancelled;
          const owned = binding?.request;
          const protocolSubject = binding?.protocolSubject;
          const host = this.permissionHost, operation = this.operation;
          if (!host || !operation) return this.refuse('no permission owner is configured for subagents, so asks cannot be decided');
          if (!binding || !owned || !protocolSubject) return this.refuse('the permission ask was not a well-formed ACP request');
          if (!this.sessionId || owned.sessionId !== this.sessionId || !owned.toolCall.toolCallId || !wellFormedPermissionOptions(owned.options))
            return this.refuse('the permission ask named another session or offered malformed options');
          offered = owned.options;
          // The runner's ceiling is a fact of the task: a call outside it is refused here, before anyone is asked.
          const outside = runnerCeilingRefusal(this.task, owned.toolCall);
          if (outside) {
            const refusal = permissionOutcomeFor(owned.options, { approved: false, remember: false });
            binding.defer(refusal, undefined, false, () => {});
            deferred = true;
            this.info.lastRefusal = { at: Date.now(), reason: outside };
            logger.warn('AcpConnection: a call outside the runner ceiling was refused', { id: this.id, reason: outside });
            return refusal;
          }
          // The ask waits for its decision: it ends when the decision model answers or fails, or the ask is withdrawn.
          const signal = AbortSignal.any([this.lifetime.signal, binding.signal]);
          const wire = binding;
          const assertCurrent = () => { signal.throwIfAborted(); wire.assertCurrent(); operation.assertCurrent(); };
          assertCurrent();
          // Capture the actual originating goal, never the child tool title or generated task prose.
          // Decided for the runner's own project and session: its folder's rules, trust and answers, no other's.
          // And as the turn of whoever started it, when that is recorded (a runner anyone but the owner started reads only).
          const decide = () => admitExternalRequest(host, { connectionId: this.id, destination: this.spawnCmd[0] ?? '', signal, assertCurrent, sessionId: this.task.sessionId, workingDirectory: this.task.workingDirectory },
            { ...operation, assertCurrent: () => {} }, {
              tool: owned.toolCall.title ?? 'ACP action', protocolSubject,
              args: { ...(owned.toolCall.rawInput && typeof owned.toolCall.rawInput === 'object' && !Array.isArray(owned.toolCall.rawInput)
                ? owned.toolCall.rawInput as Record<string, unknown> : {}),
                // Set here, after the agent's own input, so its words cannot stand in for them: the ask names the runner
                // by its task and says the folder it works in (permissions/ask-presentation.ts runnerAsk).
                destination: { command: this.spawnCmd, cwd: this.task.workingDirectory, runnerTask: this.task.description } },
            });
          admission = await (this.task.inputParty ? withInputParty(this.task.inputParty, decide) : decide());
          // An ask nobody answered (withdrawn: the runner or its run went) is told to the runner as exactly that: cancelled,
          // never as the owner's refusal. The runner's ask carries no deadline (it is raised with none); `timed-out` is read
          // only for a question some other raiser gave one. A refusal the gate gave a reason for keeps its words on the run.
          const unanswered = admission.result.unanswered;
          if (!admission.result.approved && (unanswered !== undefined || admission.result.detail)) {
            this.noteRefusal(unanswered === 'withdrawn' ? 'nobody answered: the ask was withdrawn'
              : unanswered === 'timed-out' ? 'nobody answered before the ask timed out' : admission.result.detail!);
          }
          const response: RequestPermissionResponse = unanswered !== undefined && !admission.result.approved ? cancelled
            : permissionOutcomeFor(owned.options, { approved: admission.result.approved, remember: false });
          // The wire checks once more, immediately before the response bytes are written.
          wire.defer(response, admission, admission.result.approved && response.outcome.outcome === 'selected', () => {});
          deferred = true;
          return response;
        } catch (error) {
          if (this.lifetime.signal.aborted) return cancelled;
          const reason = `the permission ask could not be decided: ${summarizeError(error)}`;
          // An ask that could not be decided is refused, and a refusal reaches the runner as its own reject option when
          // it offered one (the wire still checks it before it is written); otherwise as cancelled.
          if (offered && binding && !deferred) {
            try {
              const refusal = permissionOutcomeFor(offered, { approved: false, remember: false });
              if (refusal.outcome.outcome === 'selected') {
                binding.defer(refusal, undefined, false, () => {});
                this.noteRefusal(reason);
                return refusal;
              }
            } catch { /* the ask moved on meanwhile: refused as cancelled below */ }
          }
          return this.refuse(reason);
        } finally { if (!deferred) admission?.close(); }
      },

      /** Handle session update notifications from the subagent. */
      sessionUpdate: async (params: SessionNotification): Promise<void> => {
        const update = params.update;

        // Count tool calls
        if (update.sessionUpdate === 'tool_call') {
          this.toolCallsMade++;
        }

        // Collect streamed text: the whole answer (capped) for `output`, a short tail for progress.
        const text = messageChunkText(update);
        if (text) {
          const room = OUTPUT_CAP_CHARS - this.outputText.length;
          this.outputText += text.slice(0, Math.max(room, 0));
          if (text.length > room) this.outputTruncated = true;
          this.lastProgressText = (this.lastProgressText + text).slice(-1000);
          this.info.progress = this.lastProgressText.slice(-200);
          if (this.runtimeBus) {
            emitAgentStreamDelta(this.runtimeBus, this.emitterContext(), {
              agentId: this.id,
              content: text,
              accumulated: this.lastProgressText,
            });
          }
        }
      },
    };
  }

  private buildPromptText(): string {
    const parts: string[] = [`Task: ${this.task.description}`];

    if (this.task.context) {
      parts.push(`Context:\n${this.task.context}`);
    }

    if (this.task.tools.length > 0) {
      parts.push(`Available tools: ${this.task.tools.join(', ')}. A permission request for any other kind of tool call is refused.`);
    }
    if (this.task.writeScope?.length) {
      parts.push(`Write only inside: ${this.task.writeScope.join(', ')}. Edits elsewhere, and commands, are refused.`);
    }

    if (this.task.model) {
      parts.push(`Use model: ${this.task.model}`);
    }

    return parts.join('\n\n');
  }
}
