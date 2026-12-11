import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import { AcpAgentDriver, type AcpSpawnFn } from '@goodvibes/driver-acp';
import {
  drainStream,
  formatHandoffPrefix,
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
    const baseClean = baseUrl!.replace(/\/$/, '');

    const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024;
    const parseOpenCodeSseStream = async (
      body: ReadableStream<Uint8Array>,
      callbacks: DriverTurnCallbacks,
      signal: AbortSignal,
      filterSessionId?: string,
      suppressDeltas?: () => boolean,
    ): Promise<string> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let full = '';
      const seenPartText = new Map<string, string>();
      const onAbort = (): void => {
        void reader.cancel().catch(() => {});
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      try {
        while (!signal.aborted) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (readErr) {
            if (signal.aborted) break;
            throw readErr;
          }
          if (signal.aborted || chunk.done) break;
          if (!chunk.value) continue;
          buf += decoder.decode(chunk.value, { stream: true });
          if (buf.length > MAX_SSE_BUFFER_BYTES) {
            throw new Error(`OpenCode SSE buffer exceeded ${MAX_SSE_BUFFER_BYTES} bytes`);
          }
          while (!signal.aborted) {
            const idx = buf.indexOf('\n');
            if (idx === -1) break;
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let ev: {
              type?: string;
              sessionId?: string;
              properties?: {
                sessionID?: string;
                delta?: string;
                info?: { sessionID?: string; role?: string };
                part?: { id?: string; sessionID?: string; type?: string; text?: string; role?: string };
              };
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
            const evSession = ev.sessionId
              ?? ev.properties?.sessionID
              ?? ev.properties?.part?.sessionID
              ?? ev.properties?.info?.sessionID;
            // Fail closed on shared /event bus: require exact matching sessionID
            if (filterSessionId && evSession !== filterSessionId) continue;
            if (ev.type === 'session.idle' || ev.type === 'message.completed') return full;
            if (ev.properties?.info?.role === 'user' || ev.properties?.part?.role === 'user') continue;

            let delta = ev.delta ?? ev.text ?? ev.properties?.delta ?? '';
            if (ev.properties?.part?.type === 'text' && typeof ev.properties.part.text === 'string') {
              // OpenCode part.text is cumulative; always record latest snapshot even when properties.delta was also provided
              const partId = ev.properties.part.id ?? '__default__';
              const prevText = seenPartText.get(partId) ?? '';
              const nextText = ev.properties.part.text;
              if (!delta) {
                if (nextText.startsWith(prevText)) {
                  delta = nextText.slice(prevText.length);
                } else if (nextText !== prevText) {
                  delta = nextText;
                }
              }
              seenPartText.set(partId, nextText);
            }
            if (delta && !suppressDeltas?.()) {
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
              await fetchImpl(`${baseClean}/session/${encodeURIComponent(remoteSessionId)}/permissions/${encodeURIComponent(ev.permission.id)}`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ response: approved ? 'once' : 'reject' }),
              }).catch(() => {});
            }
          }
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return full;
    };

    let handoffPrefix = formatHandoffPrefix(sessionOpts);

    return {
      driverId: 'opencode',
      sessionId: sessionOpts.sessionId,
      sendTurn: async (prompt: string, callbacks: DriverTurnCallbacks, signal: AbortSignal): Promise<DriverTurnResult> => {
        const eventStreamAbort = new AbortController();
        const onOuterAbort = (): void => eventStreamAbort.abort();
        signal.addEventListener('abort', onOuterAbort, { once: true });
        let streamedFromEventBus = '';
        let postSseActive = false;
        const startEventBus = async (): Promise<void> => {
          try {
            const evResp = await fetchImpl(`${baseClean}/event`, {
              method: 'GET',
              headers: { authorization: authHeader, accept: 'text/event-stream' },
              signal: eventStreamAbort.signal,
            });
            if (evResp.ok && evResp.body && (evResp.headers.get('content-type') ?? '').includes('text/event-stream')) {
              streamedFromEventBus = await parseOpenCodeSseStream(
                evResp.body,
                callbacks,
                eventStreamAbort.signal,
                remoteSessionId,
                () => postSseActive,
              );
            } else {
              await evResp.body?.cancel().catch(() => {});
            }
          } catch {
            // Mock or older servers without GET /event fall back cleanly to POST response
          }
        };
        const eventBusPromise = startEventBus();

        const effectivePrompt = handoffPrefix ? `${handoffPrefix}${prompt}` : prompt;
        handoffPrefix = '';
        let resp: Response;
        try {
          resp = await fetchImpl(
            `${baseClean}/session/${encodeURIComponent(remoteSessionId)}/message`,
            {
              method: 'POST',
              headers,
              signal,
              body: JSON.stringify({
                parts: [{ type: 'text', text: effectivePrompt }],
                ...(activeModel ? { model: activeModel } : {}),
              }),
            },
          );
        } catch (err) {
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          signal.removeEventListener('abort', onOuterAbort);
          if (signal.aborted) return { content: streamedFromEventBus, cancelled: true };
          throw err;
        }
        if (!resp.ok) {
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          signal.removeEventListener('abort', onOuterAbort);
          await resp.body?.cancel().catch(() => {});
          throw new Error(`OpenCode message failed: HTTP ${resp.status}`);
        }
        const contentType = resp.headers.get('content-type') ?? '';
        if (contentType.includes('text/event-stream') && resp.body) {
          postSseActive = true;
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          try {
            let postAccum = '';
            let emittedUpTo = 0;
            let diverged = false;
            const dedupCallbacks: DriverTurnCallbacks = {
              ...callbacks,
              onDelta(chunk) {
                postAccum += chunk;
                if (!streamedFromEventBus) {
                  emittedUpTo = postAccum.length;
                  callbacks.onDelta(chunk);
                  return;
                }
                if (diverged) {
                  emittedUpTo = postAccum.length;
                  callbacks.onDelta(chunk);
                  return;
                }
                if (streamedFromEventBus.startsWith(postAccum)) {
                  // Still inside prefix already streamed by /event
                  return;
                }
                if (postAccum.startsWith(streamedFromEventBus)) {
                  const start = Math.max(streamedFromEventBus.length, emittedUpTo);
                  if (postAccum.length > start) {
                    const tail = postAccum.slice(start);
                    emittedUpTo = postAccum.length;
                    callbacks.onDelta(tail);
                  }
                  return;
                }
                // POST SSE is emitting continuation text distinct from /event prefix
                diverged = true;
                const tail = postAccum.slice(emittedUpTo);
                emittedUpTo = postAccum.length;
                if (tail) callbacks.onDelta(tail);
              },
            };
            const full = await parseOpenCodeSseStream(resp.body, dedupCallbacks, signal);
            const content = diverged
              ? `${streamedFromEventBus}${full}`
              : full.length >= streamedFromEventBus.length
                ? full
                : streamedFromEventBus;
            return { content, cancelled: signal.aborted };
          } finally {
            signal.removeEventListener('abort', onOuterAbort);
          }
        }
        let json: {
          parts?: Array<{ type?: string; text?: string }>;
          text?: string;
        };
        try {
          json = (await resp.json()) as typeof json;
        } catch (err) {
          eventStreamAbort.abort();
          await eventBusPromise.catch(() => {});
          signal.removeEventListener('abort', onOuterAbort);
          if (signal.aborted) return { content: streamedFromEventBus, cancelled: true };
          throw err;
        }
        eventStreamAbort.abort();
        await eventBusPromise.catch(() => {});
        signal.removeEventListener('abort', onOuterAbort);
        const text = json.text
          ?? (json.parts ?? []).filter((p) => p.type === 'text' && p.text).map((p) => p.text!).join('');
        if (text) {
          if (!streamedFromEventBus) {
            callbacks.onDelta(text);
          } else if (text.startsWith(streamedFromEventBus) && text.length > streamedFromEventBus.length) {
            callbacks.onDelta(text.slice(streamedFromEventBus.length));
          }
        }
        return { content: text || streamedFromEventBus, cancelled: signal.aborted };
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
