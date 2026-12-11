import { randomBytes } from 'node:crypto';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  drainStream,
  sanitizeSubscriptionCliEnv,
  type AgentDriver,
  type DriverSession,
  type DriverSessionOptions,
  type DriverTurnCallbacks,
  type DriverTurnResult,
} from '@goodvibes/driver-core';

export type OpenCodeFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OpenCodeDriverOptions {
  readonly binaryPath?: string | undefined;
  /** Optional already-running loopback HTTP server URL (for managed or test servers). */
  readonly baseUrl?: string | undefined;
  readonly password?: string | undefined;
  readonly transport?: 'http' | 'acp' | undefined;
  readonly fetchImpl?: OpenCodeFetchLike | undefined;
  readonly acpSpawnImpl?: AcpSpawnFn | undefined;
}

/**
 * OpenCode CLI driver supporting loopback HTTP + SSE (`opencode serve`) with
 * per-process Basic auth (`OPENCODE_SERVER_PASSWORD`) and automatic fallback
 * to `opencode acp` via `@goodvibes/driver-acp`.
 */
export class OpenCodeAgentDriver implements AgentDriver {
  readonly id = 'opencode' as const;
  readonly displayName = 'OpenCode';
  readonly capabilities = {
    streaming: true,
    tools: true,
    steer: false,
    rollback: false,
    usageProbe: false,
  } as const;

  constructor(private readonly options: OpenCodeDriverOptions = {}) {}

  async probeStatus(): Promise<DriverStatusRecord> {
    const bin = this.options.binaryPath ?? 'opencode';
    const found = this.options.baseUrl || this.options.acpSpawnImpl ? bin : Bun.which(bin);
    return {
      id: 'opencode',
      displayName: this.displayName,
      installed: Boolean(found),
      authenticated: Boolean(found),
      ...(found ? { binaryPath: found } : {}),
      models: [],
      capabilities: this.capabilities,
    };
  }

  async startSession(sessionOpts: DriverSessionOptions): Promise<DriverSession> {
    if (this.options.transport === 'acp' || (!this.options.baseUrl && this.options.acpSpawnImpl)) {
      const acp = new AcpAgentDriver({
        id: 'opencode',
        displayName: this.displayName,
        command: [this.options.binaryPath ?? 'opencode', 'acp'],
        spawnImpl: this.options.acpSpawnImpl,
      });
      return acp.startSession(sessionOpts);
    }

    const fetchImpl = this.options.fetchImpl ?? fetch;
    const password = this.options.password ?? randomBytes(24).toString('hex');
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
    let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | null = null;
    let baseUrl = this.options.baseUrl;

    if (!baseUrl) {
      const bin = this.options.binaryPath ?? 'opencode';
      const port = 14096 + (randomBytes(2).readUInt16BE(0) % 20000);
      baseUrl = `http://127.0.0.1:${port}`;
      const env = sanitizeSubscriptionCliEnv(process.env, [], {
        OPENCODE_SERVER_PASSWORD: password,
      });
      proc = Bun.spawn([bin, 'serve', '--hostname', '127.0.0.1', '--port', String(port)], {
        cwd: sessionOpts.cwd,
        env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      void drainStream(proc.stdout);
      void drainStream(proc.stderr);
    }

    const headers = {
      'content-type': 'application/json',
      authorization: authHeader,
    };

    let createResp: Response | undefined;
    try {
      const attempts = proc ? 25 : 1;
      let lastErr: unknown;
      for (let i = 0; i < attempts; i += 1) {
        try {
          createResp = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/session`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ title: `GoodVibes ${sessionOpts.sessionId}` }),
          });
          break;
        } catch (err) {
          lastErr = err;
          if (i === attempts - 1) throw err;
          await new Promise<void>((r) => {
            const t = setTimeout(r, 150);
            (t as unknown as { unref?: () => void }).unref?.();
          });
        }
      }
      if (!createResp) throw lastErr ?? new Error('OpenCode session create failed');
      if (!createResp.ok) {
        throw new Error(`OpenCode session create failed: HTTP ${createResp.status}`);
      }
    } catch (err) {
      if (proc) {
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
      }
      throw err;
    }
    const created = (await createResp.json()) as { id?: string };
    const remoteSessionId = created.id ?? sessionOpts.sessionId;
    let activeModel = sessionOpts.model;

    return {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        const resp = await fetchImpl(
          `${baseUrl!.replace(/\/$/, '')}/session/${encodeURIComponent(remoteSessionId)}/message`,
          {
            method: 'POST',
            headers,
            signal,
            body: JSON.stringify({
              parts: [{ type: 'text', text: prompt }],
              ...(activeModel ? { model: activeModel } : {}),
            }),
          },
        );
        if (!resp.ok) {
          throw new Error(`OpenCode message failed: HTTP ${resp.status}`);
        }
        const json = (await resp.json()) as {
          parts?: Array<{ type?: string; text?: string }>;
          text?: string;
        };
        const text = json.text
          ?? (json.parts ?? []).filter((p) => p.type === 'text' && p.text).map((p) => p.text!).join('');
        if (text) callbacks.onDelta(text);
        return { content: text, cancelled: signal.aborted };
      },
      setModel: async (model: string) => {
        activeModel = model;
      },
      interrupt: async () => {
        await fetchImpl(`${baseUrl!.replace(/\/$/, '')}/session/${encodeURIComponent(remoteSessionId)}/abort`, {
          method: 'POST',
          headers,
        }).catch(() => {});
      },
      stop: async () => {
        if (proc) {
          try { proc.kill('SIGTERM'); } catch { /* exited */ }
          proc = null;
        }
      },
    };
  }
}
