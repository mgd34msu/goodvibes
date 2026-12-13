import { isAbsolute } from 'node:path';
import type { ApprovalScope } from '@goodvibes/contracts';
import type { DriverMcpServerSpec } from '@goodvibes/driver-core';
import {
  ACP_PROTOCOL_VERSION,
  mapPermissionOutcome,
  PERMISSION_OPTIONS,
  type AcpPermissionOption,
} from './protocol.ts';

/**
 * Full bidirectional ACP Agent / Server host (`goodvibes acp`) lifted from
 * `main@0793f5bee:platform/acp/agent.ts`:
 * - Supports `initialize`, `authenticate`, `session/new` (with stdio MCP translation + http/sse MCP rejection),
 *   `session/load`, `session/close`, `session/prompt`, `session/cancel`
 * - Enforces single-flight prompt per session & tracks `submitting` cancel race cleanly
 * - Streams `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, and `tool_call_update`
 * - Supports bidirectional server -> client `session/request_permission` requests correlated by JSON-RPC `id`
 *   with timeout/disconnect fail-closed to `{ approved: false, scope: 'once' }`
 * - Maps prompt outcomes honestly (`completed` -> `end_turn`, `cancelled` -> `cancelled`, `failed` -> JSON-RPC error).
 */

export interface AcpHostToolUpdate {
  readonly callId: string;
  readonly title: string;
  readonly kind?: string | undefined;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly error?: string | undefined;
  readonly isStart?: boolean | undefined;
}

export interface AcpHostPermissionRequest {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly kind?: string | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly options?: readonly AcpPermissionOption[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type AcpPromptOutcome =
  | void
  | { readonly outcome: 'completed' }
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'failed'; readonly error: string };

export interface AcpHostTurnHandler {
  createSession(cwd: string, mcpServers?: readonly DriverMcpServerSpec[]): Promise<string>;
  loadSession?(sessionId: string): Promise<boolean>;
  closeSession?(sessionId: string): Promise<void>;
  cancelSession?(sessionId: string): Promise<void>;
  supportsHttpMcp?: boolean | undefined;
  runPrompt(
    sessionId: string,
    prompt: string,
    onDelta: (text: string) => void,
    onToolUpdate?: (update: AcpHostToolUpdate) => void,
    extra?: {
      readonly onThinkingDelta?: ((text: string) => void) | undefined;
      readonly requestPermission?: ((req: AcpHostPermissionRequest) => Promise<{ readonly approved: boolean; readonly scope: ApprovalScope }>) | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<AcpPromptOutcome>;
}

export interface AcpStdioHostHandle {
  handleLine(raw: string): Promise<void>;
  requestPermission(req: AcpHostPermissionRequest): Promise<{ readonly approved: boolean; readonly scope: ApprovalScope }>;
  dispose(): Promise<void>;
}

interface PendingClientResponse {
  readonly resolve: (result: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
}

interface ActivePromptState {
  phase: 'submitting' | 'running';
  cancelled: boolean;
  readonly abortController: AbortController;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseSessionMcpServers(
  rawList: unknown,
  supportsHttpMcp: boolean,
): { readonly ok: true; readonly servers: DriverMcpServerSpec[] } | { readonly ok: false; readonly message: string } {
  if (rawList === undefined || rawList === null) return { ok: true, servers: [] };
  if (!Array.isArray(rawList)) {
    return { ok: false, message: 'mcpServers must be an array' };
  }
  const out: DriverMcpServerSpec[] = [];
  for (const item of rawList) {
    const rec = asRecord(item);
    if (!rec) return { ok: false, message: 'Each mcpServers entry must be an object' };
    const name = typeof rec['name'] === 'string' && rec['name'].trim() ? rec['name'].trim() : '';
    if (name && FORBIDDEN_RECORD_KEYS.has(name)) {
      return { ok: false, message: `Invalid MCP server name "${name}"` };
    }
    const transportType = typeof rec['type'] === 'string' ? rec['type'].toLowerCase() : '';
    if (transportType === 'http' || transportType === 'sse' || typeof rec['url'] === 'string') {
      if (!supportsHttpMcp) {
        return {
          ok: false,
          message: `Unsupported MCP transport "${transportType || 'http'}" for server "${name || 'unnamed'}"; this ACP agent only supports stdio MCP servers`,
        };
      }
      if (!name || typeof rec['url'] !== 'string' || !rec['url'].trim()) {
        return { ok: false, message: 'HTTP MCP server entry requires name and url' };
      }
      const parsedHeaders = Object.create(null) as Record<string, string>;
      if (Array.isArray(rec['headers'])) {
        for (const h of rec['headers']) {
          const hr = asRecord(h);
          if (hr && typeof hr['name'] === 'string' && hr['name'].trim() && typeof hr['value'] === 'string') {
            if (FORBIDDEN_RECORD_KEYS.has(hr['name'].trim())) {
              return { ok: false, message: `Invalid MCP header name "${hr['name'].trim()}"` };
            }
            parsedHeaders[hr['name']] = hr['value'];
          }
        }
      } else {
        const headerObj = asRecord(rec['headers']);
        if (headerObj) {
          for (const [hk, hv] of Object.entries(headerObj)) {
            if (hk.trim() && typeof hv === 'string') {
              if (FORBIDDEN_RECORD_KEYS.has(hk.trim())) {
                return { ok: false, message: `Invalid MCP header name "${hk.trim()}"` };
              }
              parsedHeaders[hk] = hv;
            }
          }
        }
      }
      out.push({
        id: name,
        url: rec['url'].trim(),
        ...(Object.keys(parsedHeaders).length > 0 ? { headers: parsedHeaders } : {}),
      });
      continue;
    }
    const command = typeof rec['command'] === 'string' ? rec['command'].trim() : '';
    if (!name || !command) {
      return { ok: false, message: 'Stdio MCP server entry requires non-empty name and command' };
    }
    const args = Array.isArray(rec['args'])
      ? (rec['args'] as unknown[]).filter((a): a is string => typeof a === 'string')
      : [];
    const env = Object.create(null) as Record<string, string>;
    if (Array.isArray(rec['env'])) {
      for (const e of rec['env']) {
        const er = asRecord(e);
        if (er && typeof er['name'] === 'string' && typeof er['value'] === 'string') {
          if (FORBIDDEN_RECORD_KEYS.has(er['name'].trim())) {
            return { ok: false, message: `Invalid MCP env name "${er['name'].trim()}"` };
          }
          env[er['name']] = er['value'];
        }
      }
    }
    out.push({
      id: name,
      command: [command, ...args],
      ...(Object.keys(env).length > 0 ? { env } : {}),
    });
  }
  return { ok: true, servers: out };
}

export function createAcpStdioHost(
  handler: AcpHostTurnHandler,
  io: {
    readonly writeLine: (line: string) => void;
    readonly permissionTimeoutMs?: number | undefined;
  },
): AcpStdioHostHandle {
  const send = (obj: Record<string, unknown>): void => {
    if (disposed) return;
    io.writeLine(JSON.stringify(obj));
  };

  let nextServerReqId = 1;
  let disposed = false;
  const pendingClientResponses = new Map<string, PendingClientResponse>();
  const activePrompts = new Map<string, ActivePromptState>();
  const knownSessions = new Set<string>();
  const defaultPermissionTimeoutMs = Math.max(1_000, io.permissionTimeoutMs ?? 120_000);

  const requestClient = (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (disposed) {
      return Promise.reject(new Error('ACP host disposed'));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`ACP client request "${method}" aborted`));
    }
    const id = `gv-req-${nextServerReqId++}`;
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        if (pendingClientResponses.delete(id)) {
          cleanup();
          reject(new Error(`ACP client request "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      const onAbort = (): void => {
        if (pendingClientResponses.delete(id)) {
          clearTimeout(timer);
          cleanup();
          reject(new Error(`ACP client request "${method}" aborted`));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pendingClientResponses.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
      });
      try {
        send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (pendingClientResponses.delete(id)) {
          clearTimeout(timer);
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  };

  const requestPermission = async (
    req: AcpHostPermissionRequest,
  ): Promise<{ readonly approved: boolean; readonly scope: ApprovalScope }> => {
    const options = req.options && req.options.length > 0 ? req.options : PERMISSION_OPTIONS;
    try {
      const result = await requestClient(
        'session/request_permission',
        {
          sessionId: req.sessionId,
          toolCall: {
            toolCallId: req.toolCallId,
            title: req.title,
            ...(req.kind ? { kind: req.kind } : {}),
            status: 'pending',
            ...(req.rawInput ? { rawInput: req.rawInput } : {}),
          },
          options,
        },
        req.timeoutMs ?? defaultPermissionTimeoutMs,
        req.signal,
      );
      return mapPermissionOutcome(result, options);
    } catch {
      // Fail closed on timeout, cancel, or client disconnect
      return { approved: false, scope: 'once' };
    }
  };

  return {
    requestPermission,

    async handleLine(raw: string): Promise<void> {
      if (disposed) return;
      const trimmed = raw.trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      const msg = asRecord(parsed);
      if (!msg) return;
      const id = msg['id'];
      const method = typeof msg['method'] === 'string' ? msg['method'] : '';

      // 1. Incoming JSON-RPC response from the ACP client (completing a server->client request like session/request_permission)
      if (!method && (typeof id === 'string' || typeof id === 'number')) {
        const key = String(id);
        const pending = pendingClientResponses.get(key);
        if (pending) {
          pendingClientResponses.delete(key);
          if (pending.timer) clearTimeout(pending.timer);
          const errObj = asRecord(msg['error']);
          if (errObj) {
            pending.reject(new Error(String(errObj['message'] ?? 'ACP client returned error')));
          } else {
            pending.resolve(msg['result']);
          }
        }
        return;
      }

      if (!method) return;
      const params = asRecord(msg['params']) ?? {};

      try {
        if (method === 'initialize') {
          const requestedVer = typeof params['protocolVersion'] === 'number' && Number.isFinite(params['protocolVersion'])
            ? Math.max(1, Math.floor(params['protocolVersion']))
            : ACP_PROTOCOL_VERSION;
          const negotiatedVer = Math.min(requestedVer, ACP_PROTOCOL_VERSION);
          if (id !== undefined) {
            send({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: negotiatedVer,
                agentInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
                agentCapabilities: {
                  loadSession: Boolean(handler.loadSession),
                  promptCapabilities: {
                    image: false,
                    audio: false,
                    embeddedContext: false,
                  },
                  mcpCapabilities: {
                    http: Boolean(handler.supportsHttpMcp),
                    sse: false,
                  },
                  sessionCapabilities: {
                    close: {},
                  },
                },
                authMethods: [],
              },
            });
          }
          return;
        }

        if (method === 'authenticate') {
          if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
          return;
        }

        if (method === 'session/new') {
          const rawCwd = typeof params['cwd'] === 'string' && params['cwd'].trim() ? params['cwd'].trim() : process.cwd();
          if (!isAbsolute(rawCwd)) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'cwd must be an absolute path' } });
            return;
          }
          const parsedMcp = parseSessionMcpServers(params['mcpServers'], Boolean(handler.supportsHttpMcp));
          if (!parsedMcp.ok) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: parsedMcp.message } });
            return;
          }
          const sessionId = await handler.createSession(rawCwd, parsedMcp.servers);
          if (disposed) {
            if (handler.closeSession) await handler.closeSession(sessionId).catch(() => {});
            return;
          }
          knownSessions.add(sessionId);
          if (id !== undefined) {
            send({ jsonrpc: '2.0', id, result: { sessionId } });
          }
          return;
        }

        if (method === 'session/load') {
          const sessionId = String(params['sessionId'] ?? '');
          const loaded = handler.loadSession ? await handler.loadSession(sessionId) : false;
          if (disposed) {
            if (loaded && handler.closeSession) {
              await handler.closeSession(sessionId).catch(() => {});
            }
            return;
          }
          if (!loaded) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Session not found: ${sessionId}` } });
            return;
          }
          knownSessions.add(sessionId);
          if (id !== undefined) send({ jsonrpc: '2.0', id, result: { sessionId } });
          return;
        }

        if (method === 'session/close') {
          const sessionId = String(params['sessionId'] ?? '');
          const active = activePrompts.get(sessionId);
          if (active) {
            active.cancelled = true;
            active.abortController.abort();
          }
          if (sessionId && handler.cancelSession && active) {
            await handler.cancelSession(sessionId).catch(() => {});
          }
          if (sessionId && handler.closeSession) {
            await handler.closeSession(sessionId);
          }
          knownSessions.delete(sessionId);
          if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
          return;
        }

        if (method === 'session/cancel') {
          const sessionId = String(params['sessionId'] ?? '');
          const active = activePrompts.get(sessionId);
          if (active) {
            active.cancelled = true;
            active.abortController.abort();
          }
          if (sessionId && handler.cancelSession) {
            await handler.cancelSession(sessionId);
          }
          if (id !== undefined) send({ jsonrpc: '2.0', id, result: { cancelled: true } });
          return;
        }

        if (method === 'session/prompt') {
          const sessionId = String(params['sessionId'] ?? '');
          if (!sessionId) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'sessionId is required' } });
            return;
          }
          if (!knownSessions.has(sessionId)) {
            if (id !== undefined) {
              send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown or closed ACP session "${sessionId}"` } });
            }
            return;
          }
          if (activePrompts.has(sessionId)) {
            if (id !== undefined) {
              send({ jsonrpc: '2.0', id, error: { code: -32000, message: `A prompt is already active for session "${sessionId}"` } });
            }
            return;
          }
          const blocks = Array.isArray(params['prompt']) ? params['prompt'] : [];
          const prompt = blocks
            .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
            .join('\n')
            .trim();

          const state: ActivePromptState = {
            phase: 'running',
            cancelled: false,
            abortController: new AbortController(),
          };
          activePrompts.set(sessionId, state);

          try {
            const seenTools = new Set<string>();
            const outcome = await handler.runPrompt(
              sessionId,
              prompt,
              (delta) => {
                send({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId,
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta } },
                  },
                });
              },
              (tool) => {
                const isFirst = tool.isStart ?? !seenTools.has(tool.callId);
                seenTools.add(tool.callId);
                if (isFirst && (tool.status === 'pending' || tool.status === 'in_progress')) {
                  send({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId,
                      update: {
                        sessionUpdate: 'tool_call',
                        toolCallId: tool.callId,
                        title: tool.title,
                        ...(tool.kind ? { kind: tool.kind } : {}),
                        status: tool.status,
                      },
                    },
                  });
                } else {
                  send({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId,
                      update: {
                        sessionUpdate: 'tool_call_update',
                        toolCallId: tool.callId,
                        title: tool.title,
                        ...(tool.kind ? { kind: tool.kind } : {}),
                        status: tool.status,
                        ...(tool.error
                          ? { content: [{ type: 'content', content: { type: 'text', text: tool.error } }] }
                          : {}),
                      },
                    },
                  });
                }
              },
              {
                onThinkingDelta: (thought) => {
                  send({
                    jsonrpc: '2.0',
                    method: 'session/update',
                    params: {
                      sessionId,
                      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: thought } },
                    },
                  });
                },
                requestPermission: (req) => requestPermission({
                  ...req,
                  signal: req.signal && req.signal !== state.abortController.signal
                    ? AbortSignal.any([req.signal, state.abortController.signal])
                    : req.signal ?? state.abortController.signal,
                }),
                signal: state.abortController.signal,
              },
            );

            if (id !== undefined) {
              if (outcome && outcome.outcome === 'failed') {
                send({ jsonrpc: '2.0', id, error: { code: -32000, message: outcome.error || 'Prompt execution failed' } });
              } else if (state.cancelled || state.abortController.signal.aborted || (outcome && outcome.outcome === 'cancelled')) {
                send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
              } else {
                send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
              }
            }
          } finally {
            activePrompts.delete(sessionId);
          }
          return;
        }

        if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
      } catch (err) {
        if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
        }
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (const pending of pendingClientResponses.values()) {
        if (pending.timer) clearTimeout(pending.timer);
        pending.reject(new Error('ACP host disposed'));
      }
      pendingClientResponses.clear();

      for (const [sid, active] of activePrompts.entries()) {
        active.cancelled = true;
        active.abortController.abort();
        if (handler.cancelSession) {
          await handler.cancelSession(sid).catch(() => {});
        }
      }
      activePrompts.clear();

      if (handler.closeSession) {
        for (const sid of [...knownSessions]) {
          await handler.closeSession(sid).catch(() => {});
        }
      }
      knownSessions.clear();
    },
  };
}
