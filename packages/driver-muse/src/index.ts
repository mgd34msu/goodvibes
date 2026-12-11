import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import {
  assertDriverModelCompatible,
  createStderrRingBuffer,
  drainStream,
  formatHandoffPrefix,
  NdjsonLineBuffer,
  redactLocalText,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
  type DriverUsageLimits,
  type DriverUsageWindow,
} from '@goodvibes/driver-core';

export interface MuseSubprocessLike {
  readonly stdin: { write(data: string | Uint8Array): number | Promise<number> };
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
  readonly spawnImpl?: MuseSpawnFn | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
}

interface PendingReq {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

function defaultSpawn(cmd: readonly string[], opts: { readonly cwd: string; readonly env: Record<string, string> }): MuseSubprocessLike {
  return Bun.spawn([...cmd], {
    cwd: opts.cwd,
    env: opts.env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * Meta Muse Code CLI driver (`muse serve --trust-workspace`) over MSP stdio
 * NDJSON JSON-RPC 2.0. Strips `META_API_KEY`, sets `MUSE_NO_AUTO_UPDATE=1`,
 * enforces Meta-family model routing, bridges `approval/requested`, and tracks
 * live subscription quota updates (`usage/changed`).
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

  private usageWindows: DriverUsageWindow[] = [];

  constructor(private readonly options: MuseDriverOptions = {}) {}

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'muse';
    const found = this.options.spawnImpl ? bin : Bun.which(bin);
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
      models: ['meta/llama-4-maverick', 'meta/llama-4-scout'],
      capabilities: this.capabilities,
    };
  }

  async probeUsage(): Promise<DriverUsageLimits> {
    return {
      driverId: 'muse',
      available: this.usageWindows.length > 0,
      summary: this.usageWindows.length > 0
        ? this.usageWindows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · ')
        : 'Quota updates arrive from Muse session events',
      windows: [...this.usageWindows],
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    assertDriverModelCompatible('muse', sessionOpts.model);
    const bin = this.options.binaryPath ?? 'muse';
    const env = sanitizeSubscriptionCliEnv(
      this.options.env ?? process.env,
      ['META_API_KEY', 'META_ACCESS_TOKEN'],
      { MUSE_NO_AUTO_UPDATE: '1' },
    );
    const spawnImpl = this.options.spawnImpl ?? defaultSpawn;
    const proc = spawnImpl([bin, 'serve', '--trust-workspace'], { cwd: sessionOpts.cwd, env });

    let nextId = 1;
    let closed = false;
    let museSessionId = '';
    const pending = new Map<number, PendingReq>();

    interface ActiveTurn {
      callbacks: DriverTurnCallbacks;
      output: string;
      resolve: (res: DriverTurnResult) => void;
      reject: (err: Error) => void;
    }
    let activeTurn: ActiveTurn | null = null;
    const stderrRing = createStderrRingBuffer();
    let handoffPrefix = formatHandoffPrefix(sessionOpts);

    const writeMsg = (payload: Record<string, unknown>): void => {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    const request = (method: string, params: unknown): Promise<unknown> => {
      const id = nextId++;
      return new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        writeMsg({ jsonrpc: '2.0', id, method, params });
      });
    };

    const handleServerRequest = async (id: number | string, method: string, params: Record<string, unknown>): Promise<void> => {
      if (method === 'approval/requested') {
        const toolName = String(params['toolName'] ?? params['kind'] ?? 'muse_action');
        const command = typeof params['command'] === 'string' ? params['command'] : undefined;
        const approved = activeTurn
          ? await activeTurn.callbacks.onApproval({
              callId: String(params['approvalId'] ?? randomUUID()),
              toolName,
              riskClass: command ? 'exec' : 'write',
              summary: command ? `Muse: ${redactLocalText(command).slice(0, 80)}` : `Muse ${toolName}`,
              command,
            })
          : false;
        writeMsg({ jsonrpc: '2.0', id, result: { decision: approved ? 'allow' : 'deny' } });
        return;
      }
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unsupported method: ${method}` } });
    };

    const handleNotification = (method: string, params: Record<string, unknown>): void => {
      if (method === 'usage/changed') {
        const windows: DriverUsageWindow[] = [];
        for (const key of ['session', 'weekly']) {
          const w = asRecord(params[key]);
          if (w && typeof w['usedPct'] === 'number') {
            windows.push({
              label: key,
              usedPct: Math.round(w['usedPct']),
              resetsAt: typeof w['resetsAt'] === 'string' ? w['resetsAt'] : undefined,
            });
          }
        }
        if (windows.length > 0) this.usageWindows = windows;
        return;
      }
      if (!activeTurn) return;
      if (method === 'item/delta') {
        const delta = typeof params['delta'] === 'string' ? params['delta'] : typeof params['text'] === 'string' ? params['text'] : '';
        if (delta) {
          activeTurn.output += delta;
          activeTurn.callbacks.onDelta(delta);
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
        if (status === 'failed') turn.reject(new Error(String(params['error'] ?? 'Muse turn failed')));
        else turn.resolve({ content: turn.output, cancelled: status === 'interrupted' });
      }
    };

    const readLoop = async (): Promise<void> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      const lineBuf = new NdjsonLineBuffer();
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
                const err = asRecord(msg['error']);
                if (err) p.reject(new Error(String(err['message'] ?? 'Muse RPC error')));
                else p.resolve(msg['result']);
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
        const tail = stderrRing.tail();
        const suffix = tail ? ` (stderr: ${tail})` : '';
        for (const p of pending.values()) p.reject(new Error(`Muse CLI disconnected${suffix}`));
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
      const started = asRecord(await request('session/start', {
        cwd: sessionOpts.cwd,
        approvalMode: 'promptUnmatched',
        ...(sessionOpts.model ? { model: sessionOpts.model.replace(/^meta\//i, '') } : {}),
      }));
      museSessionId = String(started?.['sessionId'] ?? sessionOpts.sessionId);
    } catch (err) {
      closed = true;
      try { proc.kill('SIGTERM'); } catch { /* exited */ }
      throw err;
    }

    return {
      driverId: 'muse',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        return new Promise<DriverTurnResult>((resolve, reject) => {
          const cleanup = (): void => { signal.removeEventListener('abort', onAbort); };
          const onAbort = (): void => {
            void request('turn/interrupt', { sessionId: museSessionId }).catch(() => {});
          };
          activeTurn = {
            callbacks,
            output: '',
            resolve: (r) => { cleanup(); resolve(r); },
            reject: (e) => { cleanup(); reject(e); },
          };
          signal.addEventListener('abort', onAbort, { once: true });
          const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
          handoffPrefix = '';
          void request('turn/start', { sessionId: museSessionId, prompt: effectivePrompt }).catch((err: unknown) => {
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
        await request('turn/interrupt', { sessionId: museSessionId });
      },
      stop: async () => {
        closed = true;
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
      },
    };
  }
}
