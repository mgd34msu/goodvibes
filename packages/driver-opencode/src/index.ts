import { randomBytes } from 'node:crypto';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  drainStream,
  redactLocalText,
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

    let created: { id?: string };
    try {
      let createResp: Response | undefined;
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
        await createResp.body?.cancel().catch(() => {});
        throw new Error(`OpenCode session create failed: HTTP ${createResp.status}`);
      }
      created = (await createResp.json()) as { id?: string };
    } catch (err) {
      if (proc) {
        try { proc.kill('SIGTERM'); } catch { /* exited */ }
      }
      // Automatic fallback to `opencode acp` when local `opencode serve` fails to boot
      if (!this.options.baseUrl && !this.options.fetchImpl) {
        const acp = new AcpAgentDriver({
          id: 'opencode',
          displayName: this.displayName,
          command: [this.options.binaryPath ?? 'opencode', 'acp'],
          spawnImpl: this.options.acpSpawnImpl,
        });
        return acp.startSession(sessionOpts);
      }
      throw err;
    }
    const remoteSessionId = created.id ?? sessionOpts.sessionId;
    let activeModel = sessionOpts.model;

    return {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        let resp: Response;
        try {
          resp = await fetchImpl(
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
        } catch (err) {
          if (signal.aborted) return { content: '', cancelled: true };
          throw err;
        }
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`OpenCode message failed: HTTP ${resp.status}`);
        }
        const contentType = resp.headers.get('content-type') ?? '';
        if (contentType.includes('text/event-stream') && resp.body) {
          const reader = resp.body.getReader();
          const decoder = new TextDecoder();
          let buf = '';
          let full = '';
          try {
            while (!signal.aborted) {
              let chunk: Awaited<ReturnType<typeof reader.read>>;
              try {
                chunk = await reader.read();
              } catch (readErr) {
                if (signal.aborted) break;
                throw readErr;
              }
              if (chunk.done) break;
              if (!chunk.value) continue;
              buf += decoder.decode(chunk.value, { stream: true });
              while (true) {
                const idx = buf.indexOf('\n');
                if (idx === -1) break;
                const line = buf.slice(0, idx).replace(/\r$/, '');
                buf = buf.slice(idx + 1);
                if (!line.startsWith('data:')) continue;
                const payload = line.slice(5).trim();
                if (!payload || payload === '[DONE]') continue;
                let ev: {
                  type?: string;
                  delta?: string;
                  text?: string;
                  tool?: { id?: string; name?: string; status?: string; detail?: string; error?: string };
                  permission?: { id?: string; toolName?: string; summary?: string };
                };
                try {
                  ev = JSON.parse(payload) as typeof ev;
                } catch {
                  continue;
                }
                const delta = ev.delta ?? ev.text ?? '';
                if (delta) {
                  full += delta;
                  callbacks.onDelta(delta);
                }
                if (ev.tool) {
                  const callId = ev.tool.id ?? (ev.tool.name ? `oc_${Date.now()}` : undefined);
                  const redactedDetail = ev.tool.detail !== undefined ? redactLocalText(ev.tool.detail) : undefined;
                  if (callId && (ev.tool.status === 'done' || ev.tool.status === 'error')) {
                    const errText = ev.tool.status === 'error'
                      ? redactLocalText(ev.tool.error ?? ev.tool.detail ?? 'Tool error')
                      : undefined;
                    callbacks.onToolResult(callId, ev.tool.status, redactedDetail, errText);
                  } else if (callId && ev.tool.name) {
                    callbacks.onToolCall({
                      callId,
                      toolName: ev.tool.name,
                      label: `OpenCode ${ev.tool.name}`,
                      status: 'running',
                      startedAt: Date.now(),
                    });
                  }
                }
                if (ev.permission?.id) {
                  let approved = false;
                  try {
                    approved = await callbacks.onApproval({
                      callId: ev.permission.id,
                      toolName: ev.permission.toolName ?? 'opencode_action',
                      riskClass: 'exec',
                      summary: redactLocalText(ev.permission.summary ?? 'OpenCode permission request'),
                    });
                  } catch {
                    approved = false;
                  }
                  await fetchImpl(`${baseUrl!.replace(/\/$/, '')}/session/${encodeURIComponent(remoteSessionId)}/permissions/${encodeURIComponent(ev.permission.id)}`, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ response: approved ? 'once' : 'reject' }),
                  }).catch(() => {});
                }
              }
            }
          } finally {
            if (signal.aborted) {
              await reader.cancel().catch(() => {});
            }
            reader.releaseLock();
          }
          return { content: full, cancelled: signal.aborted };
        }
        let json: {
          parts?: Array<{ type?: string; text?: string }>;
          text?: string;
        };
        try {
          json = (await resp.json()) as typeof json;
        } catch (err) {
          if (signal.aborted) return { content: '', cancelled: true };
          throw err;
        }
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
