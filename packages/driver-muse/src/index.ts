import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  buildMuseHarnessEnv,
  createStderrRingBuffer,
  drainStream,
  formatHandoffPrefix,
  NdjsonLineBuffer,
  redactLocalText,
  resolveHarnessBinary,
  resolveHarnessSandboxBinds,
  type AgentDriver,
  type DriverModelInfo,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverUsageLimits,
} from '@goodvibes/driver-core';
import { spawnContainedProcess, stopChildGracefully, type SpawnSandboxPolicy } from '@goodvibes/sandbox';
import {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  museUsageLimitResetAt,
  museUsageToLimits,
  probeMuseModels,
  type MuseCommandRunner,
} from './capabilities.ts';

export {
  checkMuseStatus,
  isMuseUsageLimitFailure,
  MUSE_LATEST_DATE_MS,
  museUsageLimitResetAt,
  museUsageToLimits,
  parseMuseVersion,
  probeMuseModels,
  type MuseCommandRunner,
  type MuseProbeSpawnFn,
  type MuseStatusCheck,
} from './capabilities.ts';

export interface MuseSubprocessLike {
  readonly stdin: { write(data: string | Uint8Array): unknown; flush?: () => unknown; end?: () => unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr?: ReadableStream<Uint8Array> | undefined;
  readonly exited: Promise<number>;
  kill(signal?: number | NodeJS.Signals): void;
}

export type MuseSpawnFn = (
  cmd: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => MuseSubprocessLike;

export interface MuseDriverOptions {
  readonly binaryPath?: string | undefined;
  readonly sandboxPolicy?: SpawnSandboxPolicy | undefined;
  readonly spawnImpl?: MuseSpawnFn | undefined;
  readonly statusRunImpl?: MuseCommandRunner | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
}

const MAX_MUSE_OUTPUT_BYTES = 64 * 1024;
const MAX_MUSE_NDJSON_LINE_CHARS = 16 * 1024 * 1024;
const DEFAULT_MUSE_MODELS: readonly DriverModelInfo[] = [
  { id: 'meta/llama-4-maverick', displayName: 'Llama 4 Maverick', providerId: 'meta' },
  { id: 'meta/llama-4-scout', displayName: 'Llama 4 Scout', providerId: 'meta' },
];

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Meta Muse Code CLI driver (`muse serve --trust-workspace`) over MSP stdio
 * NDJSON JSON-RPC 2.0:
 * - Spawns through `@goodvibes/sandbox`'s `spawnContainedProcess` (OS `bwrap`/Seatbelt containment)
 * - Enforces `permissionProfile: ':ask-me'`, `approvalMode: 'promptUnmatched'`, and `disableSandbox: false`
 * - Supports `session/resume` with `sessionNotFound` fallback to `session/start`
 * - Bridges `approval/requested` (matching `availableChoices` `choiceId` when provided) + `approval/resolved`
 * - Tracks `session/tokenUsage`, `item/started`/`item/updated`/`item/completed` revisions, `usage/changed`,
 *   and 429 reset timestamps (`museUsageLimitResetAt`).
 */
export class MuseAgentDriver implements AgentDriver {
  readonly id = 'muse' as const;
  readonly displayName = 'Muse Code CLI';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: true,
    rollback: false,
    usageProbe: true,
  } as const;

  private lastUsage: DriverUsageLimits = {
    driverId: 'muse',
    available: false,
    summary: 'Quota updates arrive from Muse session events',
    windows: [],
  };

  constructor(private readonly options: MuseDriverOptions = {}) {}

  async probeStatus(): Promise<DriverStatusRecord> {
    if (this.options.statusRunImpl) {
      const checked = await checkMuseStatus({
        binaryPath: this.options.binaryPath,
        env: this.options.env,
        runImpl: this.options.statusRunImpl,
      });
      const home = homedir();
      const hasAuthPresence = Boolean(
        this.options.spawnImpl
        || (home && (existsSync(join(home, '.muse', 'auth.json')) || existsSync(join(home, '.config', 'muse')))),
      );
      return {
        id: 'muse',
        displayName: this.displayName,
        installed: checked.installed && !checked.incompleteInstall,
        authenticated: checked.installed && !checked.incompleteInstall && hasAuthPresence,
        ...(checked.version ? { version: checked.version } : {}),
        ...(checked.binaryPath ? { binaryPath: checked.binaryPath } : {}),
        models: DEFAULT_MUSE_MODELS.map((m) => m.id),
        capabilities: this.capabilities,
      };
    }
    const bin = this.options.binaryPath ?? 'muse';
    const found = this.options.spawnImpl ? bin : resolveHarnessBinary(bin, { env: this.options.env });
    const home = homedir();
    const hasAuthPresence = Boolean(
      this.options.spawnImpl
      || (home && (existsSync(join(home, '.muse', 'auth.json')) || existsSync(join(home, '.config', 'muse')))),
    );
    return {
      id: 'muse',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found) && hasAuthPresence,
      ...(found ? { binaryPath: found } : {}),
      models: DEFAULT_MUSE_MODELS.map((m) => m.id),
      capabilities: this.capabilities,
    };
  }

  async probeModels(): Promise<readonly DriverModelInfo[]> {
    const probed = await probeMuseModels({
      binaryPath: this.options.binaryPath,
      env: this.options.env,
      spawnImpl: this.options.spawnImpl,
    });
    return probed.length > 0 ? probed : DEFAULT_MUSE_MODELS;
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    return this.lastUsage;
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('muse', sessionOpts.model);
    const bin = this.options.binaryPath ?? resolveHarnessBinary('muse', { env: this.options.env }) ?? 'muse';
    const env = buildMuseHarnessEnv(this.options.env ?? process.env);

    let proc: MuseSubprocessLike;
    if (this.options.spawnImpl) {
      proc = this.options.spawnImpl([bin, 'serve', '--trust-workspace'], { cwd: sessionOpts.cwd, env });
    } else {
      const binds = resolveHarnessSandboxBinds('muse');
      const handle = spawnContainedProcess([bin, 'serve', '--trust-workspace'], {
        cwd: sessionOpts.cwd,
        env,
        sandboxPolicy: sessionOpts.sandboxPolicy ?? this.options.sandboxPolicy ?? 'contain',
        boundary: 'host-allowed',
        isolateNetwork: false,
        extraRoBinds: binds.extraRoBinds,
        extraRwBinds: binds.extraRwBinds,
      });
      if (!handle.stdin || !handle.stdout) {
        throw new Error('Muse Code CLI failed to open stdio pipes');
      }
      proc = {
        stdin: handle.stdin,
        stdout: handle.stdout,
        stderr: handle.stderr,
        exited: handle.exited,
        kill: (sig) => handle.kill(sig),
      };
    }

    let nextId = 1;
    let closed = false;
    let museSessionId = '';
    const pending = new Map<number, PendingReq>();
    const inflightApprovals = new Map<string, AbortController>();
    const itemRevisions = new Map<string, number>();

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      output: string;
      outputTruncated: boolean;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }
    let activeTurn: ActiveTurn | null = null;
    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);

    const writeMsg = (payload: Record<string, unknown>): void => {
      if (closed) return;
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const request = (method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> => {
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`Muse request "${method}" timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        pending.set(id, { resolve, reject, timer });
        writeMsg({ jsonrpc: '2.0', id, method, params });
      });
    };

    const evaluateMuseApproval = async (params: Record<string, unknown>): Promise<{
      readonly aborted: boolean;
      readonly approvalId: string;
      readonly decision: 'allow' | 'deny';
      readonly choiceId?: string | undefined;
      readonly requirementId?: string | undefined;
    }> => {
      const approvalId = String(params['approvalId'] ?? params['currentRequirementId'] ?? randomUUID());
      const toolName = String(params['toolName'] ?? params['kind'] ?? 'muse_action');
      let command: string | undefined;
      let unverifiableReason: string | undefined;
      let sawAnyCmdField = false;
      const inspectMuseCmds = (obj: Record<string, unknown> | undefined): void => {
        if (!obj) return;
        for (const key of ['command', 'cmd', 'script'] as const) {
          if (key in obj && obj[key] !== undefined) {
            sawAnyCmdField = true;
            const val = obj[key];
            if (typeof val === 'string' && val.trim()) {
              command = command ?? val.trim();
            } else if (
              (key === 'command' || key === 'cmd')
              && Array.isArray(val)
              && val.length > 0
              && val.every((el) => typeof el === 'string' && el.trim().length > 0)
            ) {
              command = command ?? (val as string[]).join(' ');
            } else {
              unverifiableReason = unverifiableReason ?? `Muse approval "${key}" payload is empty or malformed`;
            }
          }
        }
        if ('commands' in obj && obj['commands'] !== undefined) {
          sawAnyCmdField = true;
          const arr = obj['commands'];
          if (Array.isArray(arr) && arr.length > 0 && arr.every((el) => typeof el === 'string' && el.trim().length > 0)) {
            command = command ?? (arr as string[]).join(' && ');
          } else {
            unverifiableReason = unverifiableReason ?? 'Muse approval "commands" payload is empty or malformed';
          }
        }
      };
      inspectMuseCmds(params);
      inspectMuseCmds(asRecord(params['metadata']) ?? undefined);
      const lowerTool = toolName.toLowerCase();
      const isShellTool = Boolean(
        sawAnyCmdField
        || /(?:exec|bash|shell|sh|command|terminal|run_command)/.test(lowerTool),
      );
      const rawPath = typeof params['path'] === 'string' ? params['path'] : typeof params['filePath'] === 'string' ? params['filePath'] : undefined;
      const prior = inflightApprovals.get(approvalId);
      if (prior) prior.abort();
      const approvalAbort = new AbortController();
      inflightApprovals.set(approvalId, approvalAbort);

      let approved = false;
      let scope: 'once' | 'session' | 'workspace' | 'always' = 'once';
      try {
        if (activeTurn && !approvalAbort.signal.aborted) {
          const req = {
            callId: approvalId,
            toolName,
            riskClass: (isShellTool ? 'exec' : 'write') as 'exec' | 'write',
            kind: (isShellTool ? 'command' : 'file-change') as 'command' | 'file-change',
            summary: command ? `Muse: ${redactLocalText(command).slice(0, 80)}` : `Muse ${toolName}`,
            command,
            ...(rawPath ? { targetPaths: [rawPath] } : {}),
            rawInput: params,
            ...(unverifiableReason ? { unverifiableReason } : {}),
          };
          if (activeTurn.callbacks.onApprovalDetailed) {
            const detailed = await activeTurn.callbacks.onApprovalDetailed(req);
            approved = detailed.approved;
            scope = detailed.scope ?? 'once';
          } else {
            approved = await activeTurn.callbacks.onApproval(req);
          }
        }
      } catch {
        approved = false;
      } finally {
        if (inflightApprovals.get(approvalId) === approvalAbort) {
          inflightApprovals.delete(approvalId);
        }
      }

      if (approvalAbort.signal.aborted) {
        return { aborted: true, approvalId, decision: 'deny' };
      }

      const availableChoices = Array.isArray(params['availableChoices']) ? params['availableChoices'] : [];
      let choiceId: string | undefined;
      if (availableChoices.length > 0) {
        const desiredKinds = approved
          ? (scope !== 'once' ? ['allow_session', 'allow_always', 'allow_once', 'allow'] : ['allow_once', 'allow'])
          : ['deny', 'reject_once', 'reject'];
        for (const dk of desiredKinds) {
          const hit = availableChoices.find((c) => {
            const cr = asRecord(c);
            const k = String(cr?.['kind'] ?? cr?.['decision'] ?? cr?.['choiceId'] ?? '').toLowerCase();
            return k === dk;
          });
          const hitRec = asRecord(hit);
          if (typeof hitRec?.['choiceId'] === 'string') {
            choiceId = hitRec['choiceId'];
            break;
          }
        }
      }
      const requirementId = typeof params['currentRequirementId'] === 'string'
        ? params['currentRequirementId']
        : typeof params['requirementId'] === 'string'
          ? params['requirementId']
          : undefined;
      return {
        aborted: false,
        approvalId,
        decision: approved ? 'allow' : 'deny',
        ...(choiceId ? { choiceId } : {}),
        ...(requirementId ? { requirementId } : {}),
      };
    };

    const handleServerRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
      if (method === 'approval/requested') {
        const evaluated = await evaluateMuseApproval(params);
        if (evaluated.aborted) return;
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            decision: evaluated.decision,
            ...(evaluated.choiceId ? { choiceId: evaluated.choiceId } : {}),
            ...(evaluated.requirementId ? { requirementId: evaluated.requirementId } : {}),
          },
        });
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (method === 'usage/changed') {
        const normalized = museUsageToLimits(params);
        if (normalized.available) {
          this.lastUsage = normalized;
          activeTurn?.callbacks.onUsageLimitsUpdate?.(normalized);
        }
        return;
      }
      if (method === 'approval/requested' || method === 'approval/updated') {
        // Real Muse MSP emits `approval/requested` / `approval/updated` as notifications and expects `approval/decide` RPC
        void evaluateMuseApproval(params).then((evaluated) => {
          if (evaluated.aborted || closed) return;
          void request('approval/decide', {
            sessionId: museSessionId,
            approvalId: evaluated.approvalId,
            decision: evaluated.decision,
            ...(evaluated.choiceId ? { choiceId: evaluated.choiceId } : {}),
            ...(evaluated.requirementId ? { requirementId: evaluated.requirementId } : {}),
          }, 10_000).catch(() => {});
        });
        return;
      }
      if (method === 'approval/resolved') {
        const approvalId = String(params['approvalId'] ?? params['requirementId'] ?? '');
        if (approvalId) {
          const ac = inflightApprovals.get(approvalId);
          ac?.abort();
          inflightApprovals.delete(approvalId);
        }
        return;
      }
      if (!activeTurn) return;

      if (method === 'session/tokenUsage') {
        const inputTokens = typeof params['inputTokens'] === 'number' ? params['inputTokens'] : typeof params['input_tokens'] === 'number' ? params['input_tokens'] : 0;
        const outputTokens = typeof params['outputTokens'] === 'number' ? params['outputTokens'] : typeof params['output_tokens'] === 'number' ? params['output_tokens'] : 0;
        const cacheReadTokens = typeof params['cacheReadTokens'] === 'number' ? params['cacheReadTokens'] : undefined;
        activeTurn.callbacks.onUsage?.({ inputTokens, outputTokens, ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}) });
        return;
      }

      if (method === 'item/delta') {
        const delta = typeof params['delta'] === 'string' ? params['delta'] : typeof params['text'] === 'string' ? params['text'] : '';
        if (delta) {
          if (activeTurn.output.length + delta.length <= MAX_MUSE_OUTPUT_BYTES) {
            activeTurn.output += delta;
          } else if (!activeTurn.outputTruncated) {
            const rem = Math.max(0, MAX_MUSE_OUTPUT_BYTES - activeTurn.output.length);
            if (rem > 0) activeTurn.output += delta.slice(0, rem);
            activeTurn.outputTruncated = true;
          }
          activeTurn.callbacks.onDelta(delta);
        }
      } else if (method === 'item/started' || method === 'item/updated' || method === 'item/completed') {
        const item = asRecord(params['item']) ?? params;
        const callId = String(item['id'] ?? item['callId'] ?? '');
        const rev = typeof item['revision'] === 'number' ? item['revision'] : undefined;
        if (callId && rev !== undefined) {
          const prevRev = itemRevisions.get(callId) ?? -1;
          if (rev < prevRev) return;
          itemRevisions.set(callId, rev);
        }
        const kind = String(item['kind'] ?? item['type'] ?? 'tool');
        if (kind === 'message' || kind === 'agentMessage') return;
        if (method === 'item/started') {
          activeTurn.callbacks.onToolCall({
            callId: callId || randomUUID(),
            toolName: String(item['toolName'] ?? item['name'] ?? kind),
            label: redactLocalText(String(item['label'] ?? item['title'] ?? `Muse ${kind}`)),
            status: 'running',
            startedAt: Date.now(),
          });
        } else if (method === 'item/completed' && callId) {
          const failed = item['status'] === 'failed' || item['status'] === 'error' || item['isError'] === true;
          const detail = typeof item['detail'] === 'string' ? redactLocalText(item['detail']).slice(0, 200) : undefined;
          activeTurn.callbacks.onToolResult(callId, failed ? 'error' : 'done', detail, failed ? (detail ?? 'Tool error') : undefined);
        }
      } else if (method === 'item/toolCall') {
        const callId = String(params['callId'] ?? params['id'] ?? randomUUID());
        const toolName = String(params['toolName'] ?? params['name'] ?? 'muse_tool');
        activeTurn.callbacks.onToolCall({
          callId,
          toolName,
          label: redactLocalText(String(params['label'] ?? `Muse ${toolName}`)),
          status: 'running',
          startedAt: Date.now(),
        });
      } else if (method === 'item/toolResult') {
        const callId = String(params['callId'] ?? params['id'] ?? '');
        if (callId) {
          const isErr = params['isError'] === true || params['status'] === 'error';
          const detail = typeof params['detail'] === 'string' ? redactLocalText(params['detail']).slice(0, 200) : undefined;
          const errText = isErr
            ? (typeof params['error'] === 'string' ? redactLocalText(params['error']).slice(0, 200) : (detail ?? 'Tool error'))
            : undefined;
          activeTurn.callbacks.onToolResult(callId, isErr ? 'error' : 'done', detail, errText);
        }
      } else if (method === 'turn/completed') {
        const turn = activeTurn;
        activeTurn = null;
        const status = String(params['status'] ?? 'completed');
        if (status === 'failed') {
          const errText = String(params['error'] ?? 'Muse turn failed');
          if (isMuseUsageLimitFailure(errText)) {
            const resetAt = museUsageLimitResetAt(this.lastUsage);
            const resetHint = resetAt ? ` (resets at ${new Date(resetAt).toISOString()})` : '';
            turn.reject(new Error(`Muse quota limit reached${resetHint}: ${errText}`));
          } else {
            turn.reject(new Error(errText));
          }
        } else {
          turn.resolve({ content: turn.output, cancelled: status === 'interrupted' || status === 'cancelled' });
        }
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer(MAX_MUSE_NDJSON_LINE_CHARS);
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          for (const line of lineBuf.push(decoder.decode(value, { stream: true }))) {
            let msg: Record<string, unknown>;
            try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
            const id = msg['id'];
            const method = typeof msg['method'] === 'string' ? msg['method'] : undefined;
            if (method && (typeof id === 'number' || typeof id === 'string')) {
              void handleServerRequest(id, method, asRecord(msg['params']) ?? {});
            } else if (method) {
              handleNotification(method, asRecord(msg['params']) ?? {});
            } else if (typeof id === 'number') {
              const p = pending.get(id);
              if (p) {
                pending.delete(id);
                if (p.timer) clearTimeout(p.timer);
                const err = asRecord(msg['error']);
                if (err) p.reject(new Error(String(err['message'] ?? 'Muse RPC error')));
                else p.resolve(msg['result']);
              }
            }
          }
        }
      } catch (err) {
        stderrRing.append(err instanceof Error ? err.message : String(err));
      } finally {
        reader.releaseLock();
        for (const ac of inflightApprovals.values()) ac.abort();
        inflightApprovals.clear();
        const tail = stderrRing.tail();
        const suffix = tail ? ` (stderr: ${tail})` : '';
        for (const p of pending.values()) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error(`Muse CLI disconnected${suffix}`));
        }
        pending.clear();
        if (activeTurn) {
          const turn = activeTurn;
          activeTurn = null;
          turn.reject(new Error(`Muse CLI exited before turn completed${suffix}`));
        }
      }
    };

    void drainStream(proc.stderr, stderrRing);
    void readLoop();

    try {
      // ALWAYS enforce permissionProfile: ':ask-me', approvalMode: 'promptUnmatched', disableSandbox: false
      let started: Record<string, unknown> | null = null;
      let resumed = false;
      if (sessionOpts.resumeSessionId) {
        try {
          started = asRecord(await request('session/resume', {
            sessionId: sessionOpts.resumeSessionId,
            cwd: sessionOpts.cwd,
            permissionProfile: ':ask-me',
            approvalMode: 'promptUnmatched',
            disableSandbox: false,
          }));
          resumed = Boolean(started);
        } catch {
          started = null;
        }
      }
      if (!started) {
        started = asRecord(await request('session/start', {
          cwd: sessionOpts.cwd,
          permissionProfile: ':ask-me',
          approvalMode: 'promptUnmatched',
          disableSandbox: false,
          ...(sessionOpts.model ? { model: sessionOpts.model.replace(/^meta\//i, '') } : {}),
        }));
      }
      museSessionId = String(started?.['sessionId'] ?? sessionOpts.resumeSessionId ?? sessionOpts.sessionId);
      if (resumed) {
        await request('session/setApprovalMode', { sessionId: museSessionId, approvalMode: 'promptUnmatched' }, 5_000).catch(() => {});
      }
    } catch (err) {
      closed = true;
      await stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 5_000 });
      throw err;
    }

    return {
      driverId: 'muse',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        if (signal.aborted) {
          return { content: '', cancelled: true };
        }
        return new Promise<DriverTurnResult>((resolve, reject) => {
          let cancelFallbackTimer: ReturnType<typeof setTimeout> | null = null;
          const cleanup = (): void => {
            signal.removeEventListener('abort', onAbort);
            if (cancelFallbackTimer) {
              clearTimeout(cancelFallbackTimer);
              cancelFallbackTimer = null;
            }
          };
          const onAbort = (): void => {
            void request('turn/interrupt', { sessionId: museSessionId }, 2_000).catch(() => {});
            if (!cancelFallbackTimer) {
              cancelFallbackTimer = setTimeout(() => {
                if (activeTurn) {
                  const t = activeTurn;
                  activeTurn = null;
                  t.resolve({ content: t.output, cancelled: true });
                }
              }, 2_000);
              (cancelFallbackTimer as unknown as { unref?: () => void }).unref?.();
            }
          };
          activeTurn = {
            callbacks,
            output: '',
            outputTruncated: false,
            resolve: (r) => { cleanup(); resolve(r); },
            reject: (e) => { cleanup(); reject(e); },
          };
          signal.addEventListener('abort', onAbort, { once: true });
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          void request('turn/start', { sessionId: museSessionId, prompt: effectivePrompt }, 600_000).catch((err: unknown) => {
            if (activeTurn) {
              const t = activeTurn;
              activeTurn = null;
              t.reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        });
      },
      steer: async (prompt: string) => {
        await request('turn/steer', { sessionId: museSessionId, prompt });
      },
      setModel: async (model: string) => {
        assertDriverModelCompatible('muse', model);
        await request('session/setModel', { sessionId: museSessionId, model: model.replace(/^meta\//i, '') });
      },
      interrupt: async () => {
        await request('turn/interrupt', { sessionId: museSessionId }, 2_000);
      },
      stop: async () => {
        if (closed) return;
        await stopChildGracefully(proc, {
          cancel: async () => {
            await request('turn/interrupt', { sessionId: museSessionId }, 1_000).catch(() => {});
          },
          graceMs: 250,
          forcedExitMs: 5_000,
        });
        closed = true;
      },
    };
  }
}
