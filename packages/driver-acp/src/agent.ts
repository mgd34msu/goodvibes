import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApprovalScope } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  FORBIDDEN_MCP_RECORD_KEYS,
  isForbiddenMcpEnvName,
  type DriverMcpServerSpec,
} from '@goodvibes/driver-core';
import { CloudAddressError, isCloudMetadataHost, JsonInOrder } from '@goodvibes/sandbox';
import {
  ACP_PROTOCOL_VERSION,
  asRecord,
  mapPermissionOutcome,
  PERMISSION_OPTIONS,
  type AcpPermissionOption,
} from './protocol.ts';
import { firstChars, unrefTimer } from '@goodvibes/contracts';

/**
 * Full bidirectional ACP Agent / Server host (`goodvibes acp`):
 * - Supports `initialize`, `authenticate`, `session/new` (with stdio MCP translation + http/sse MCP rejection),
 *   `session/load`, `session/close`, `session/prompt`, `session/cancel`
 * - Enforces single-flight prompt per session & tracks `submitting` cancel race cleanly
 * - Streams `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, and `tool_call_update`
 * - Supports bidirectional server -> client `session/request_permission` requests correlated by JSON-RPC `id`
 *   with timeout/disconnect fail-closed to `{ approved: false, scope: 'once' }`
 * - Maps prompt outcomes honestly (`completed` -> `end_turn`, `cancelled` -> `cancelled`, `failed` -> JSON-RPC error).
 */

/** What a tool does, in the words of the protocol. */
export type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other';

export interface AcpHostToolUpdate {
  readonly callId: string;
  readonly title: string;
  readonly kind?: AcpToolKind | undefined;
  readonly status: 'pending' | 'in_progress' | 'completed' | 'failed';
  readonly error?: string | undefined;
  readonly isStart?: boolean | undefined;
}

/** A piece of a message that a loaded session has already. */
export type AcpHostHistoryPart =
  | { readonly from: 'user' | 'agent' | 'thought'; readonly text: string }
  | (AcpHostToolUpdate & { readonly from: 'tool' });

/** The text at one place of a file, before and after a change. */
export interface AcpHostFileChange {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
}

export interface AcpHostPermissionRequest {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly title: string;
  readonly kind?: AcpToolKind | undefined;
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly changes?: readonly AcpHostFileChange[] | undefined;
  readonly options?: readonly AcpPermissionOption[] | undefined;
  /** The answers that work for this card; only those are offered to the editor. */
  readonly scopes?: readonly ApprovalScope[] | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AcpHostPermissionAnswer {
  readonly approved: boolean;
  readonly scope: ApprovalScope;
  /** The option the editor picked. */
  readonly optionId?: string | undefined;
}

export type AcpPromptOutcome =
  | void
  | { readonly outcome: 'completed' }
  | { readonly outcome: 'cancelled' }
  | { readonly outcome: 'failed'; readonly error: string };

export interface AcpHostTurnHandler {
  createSession(cwd: string, mcpServers?: readonly DriverMcpServerSpec[]): Promise<string>;
  /** `onHistory` takes what the session has already, oldest first. The editor gets that before it hears that the session is loaded. */
  loadSession?(
    sessionId: string,
    mcpServers: readonly DriverMcpServerSpec[] | undefined,
    onHistory: (part: AcpHostHistoryPart) => void,
  ): Promise<boolean>;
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
      readonly requestPermission?: ((req: AcpHostPermissionRequest) => Promise<AcpHostPermissionAnswer>) | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<AcpPromptOutcome>;
}

export interface AcpStdioHostHandle {
  handleLine(raw: string): Promise<void>;
  requestPermission(req: AcpHostPermissionRequest): Promise<AcpHostPermissionAnswer>;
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

const MAX_ACP_HOST_ERROR_CHARS = 512;

function sanitizeDriverErrorText(raw: unknown): string {
  const str = (raw instanceof Error ? raw.message : String(raw ?? '')).trim();
  return str.length <= MAX_ACP_HOST_ERROR_CHARS ? str : `${firstChars(str, MAX_ACP_HOST_ERROR_CHARS - 3)}...`;
}

const HISTORY_CHUNKS = { user: 'user_message_chunk', agent: 'agent_message_chunk', thought: 'agent_thought_chunk' } as const;

function historyUpdate(part: AcpHostHistoryPart): Readonly<Record<string, unknown>> {
  if (part.from !== 'tool') return { sessionUpdate: HISTORY_CHUNKS[part.from], content: { type: 'text', text: part.text } };
  return {
    sessionUpdate: 'tool_call',
    toolCallId: part.callId,
    title: part.title,
    ...(part.kind ? { kind: part.kind } : {}),
    status: part.status,
    ...(part.error ? { content: [{ type: 'content', content: { type: 'text', text: sanitizeDriverErrorText(part.error) } }] } : {}),
  };
}

const FORBIDDEN_RECORD_KEYS = FORBIDDEN_MCP_RECORD_KEYS;

/**
 * The words of a prompt. Text and file links are what every ACP agent has to accept; the other
 * block types are not advertised, so they are refused rather than dropped.
 */
function promptText(
  blocks: readonly unknown[],
): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } {
  const lines: string[] = [];
  for (const block of blocks) {
    const b = (block && typeof block === 'object' ? block : {}) as {
      type?: unknown; text?: unknown; name?: unknown; uri?: unknown;
    };
    if (b.type === 'text') {
      if (typeof b.text === 'string') lines.push(b.text);
    } else if (b.type === 'resource_link' && typeof b.uri === 'string') {
      let target = b.uri;
      if (target.startsWith('file://')) {
        // A file address naming another host has no path here; it stays as sent.
        try { target = fileURLToPath(target); } catch { /* keep the uri */ }
      }
      const name = typeof b.name === 'string' && b.name ? b.name : target.split(/[/\\]/).filter(Boolean).pop() ?? target;
      lines.push(`${name}: ${target}`);
    } else {
      return { ok: false, message: `Unsupported prompt content: "${String(b.type ?? 'unknown')}"` };
    }
  }
  const text = lines.join('\n').trim();
  return text ? { ok: true, text } : { ok: false, message: 'The prompt is empty' };
}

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
    const rawName = typeof rec['name'] === 'string' ? rec['name'] : '';
    const name = rawName.trim();
    if (/[\x00-\x1f\x7f]/.test(rawName)) {
      return { ok: false, message: 'Invalid control characters in MCP server name' };
    }
    if (name && FORBIDDEN_RECORD_KEYS.has(name)) {
      return { ok: false, message: `Invalid MCP server name "${name}"` };
    }
    const transportType = typeof rec['type'] === 'string' ? rec['type'].trim().toLowerCase() : '';
    // Advertised capability is `mcpCapabilities.sse: false` — reject SSE unconditionally (even with whitespace)
    if (transportType === 'sse') {
      return {
        ok: false,
        message: `Unsupported MCP transport "sse" for server "${name || 'unnamed'}"; this ACP agent does not support SSE MCP servers`,
      };
    }
    if (transportType && transportType !== 'http' && transportType !== 'stdio') {
      return {
        ok: false,
        message: `Unsupported MCP transport "${transportType}" for server "${name || 'unnamed'}"`,
      };
    }
    if (transportType === 'http' || typeof rec['url'] === 'string') {
      if (!supportsHttpMcp) {
        return {
          ok: false,
          message: `Unsupported MCP transport "${transportType || 'http'}" for server "${name || 'unnamed'}"; this ACP agent only supports stdio MCP servers`,
        };
      }
      if (!name || typeof rec['url'] !== 'string' || !rec['url'].trim()) {
        return { ok: false, message: 'HTTP MCP server entry requires name and url' };
      }
      if (/[\x00-\x1f\x7f]/.test(rec['url'])) {
        return { ok: false, message: `Invalid control characters in HTTP MCP url for server "${name}"` };
      }
      const rawUrl = rec['url'].trim();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return { ok: false, message: `Invalid HTTP MCP url for server "${name}"` };
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return {
          ok: false,
          message: `Unsupported HTTP MCP url scheme "${parsedUrl.protocol}" for server "${name}"; only http: and https: are allowed`,
        };
      }
      if (parsedUrl.username || parsedUrl.password) {
        return {
          ok: false,
          message: `HTTP MCP url for server "${name}" must not contain embedded credentials`,
        };
      }
      if (isCloudMetadataHost(parsedUrl.hostname)) {
        return { ok: false, message: new CloudAddressError(parsedUrl.hostname, undefined, `the address of the MCP server "${name}"`).message };
      }
      const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
      const HEADER_BAD_VALUE_RE = /[\x00-\x08\x0a-\x1f\x7f\r\n]/;
      const parsedHeaders = Object.create(null) as Record<string, string>;
      if (rec['headers'] !== undefined && rec['headers'] !== null) {
        if (Array.isArray(rec['headers'])) {
          for (const h of rec['headers']) {
            const hr = asRecord(h);
            if (!hr || typeof hr['name'] !== 'string' || typeof hr['value'] !== 'string') {
              return { ok: false, message: `Invalid MCP header entry for server "${name}"` };
            }
            const hk = hr['name'].trim();
            if (!hk || FORBIDDEN_RECORD_KEYS.has(hk) || !HEADER_NAME_RE.test(hk)) {
              return { ok: false, message: `Invalid MCP header name "${hk}"` };
            }
            if (HEADER_BAD_VALUE_RE.test(hr['value'])) {
              return { ok: false, message: `Invalid control/CRLF characters in MCP header "${hk}"` };
            }
            parsedHeaders[hk] = hr['value'];
          }
        } else {
          const headerObj = asRecord(rec['headers']);
          if (!headerObj) {
            return { ok: false, message: `MCP headers must be an array or object for server "${name}"` };
          }
          for (const [rawHk, hv] of Object.entries(headerObj)) {
            if (typeof hv !== 'string') {
              return { ok: false, message: `Invalid non-string MCP header value for "${rawHk.trim()}"` };
            }
            const hk = rawHk.trim();
            if (!hk || FORBIDDEN_RECORD_KEYS.has(hk) || !HEADER_NAME_RE.test(hk)) {
              return { ok: false, message: `Invalid MCP header name "${hk}"` };
            }
            if (HEADER_BAD_VALUE_RE.test(hv)) {
              return { ok: false, message: `Invalid control/CRLF characters in MCP header "${hk}"` };
            }
            parsedHeaders[hk] = hv;
          }
        }
      }
      out.push({
        id: name,
        url: parsedUrl.toString(),
        ...(Object.keys(parsedHeaders).length > 0 ? { headers: parsedHeaders } : {}),
      });
      continue;
    }
    const rawCommand = typeof rec['command'] === 'string' ? rec['command'] : '';
    const command = rawCommand.trim();
    if (!name || !command) {
      return { ok: false, message: 'Stdio MCP server entry requires non-empty name and command' };
    }
    if (rawCommand.includes('\0')) {
      return { ok: false, message: `Invalid NUL byte in stdio MCP server command for "${name}"` };
    }
    const args: string[] = [];
    if (rec['args'] !== undefined && rec['args'] !== null) {
      if (!Array.isArray(rec['args'])) {
        return { ok: false, message: `Stdio MCP server args must be an array of strings for "${name}"` };
      }
      for (const arg of rec['args'] as unknown[]) {
        if (typeof arg !== 'string' || arg.includes('\0')) {
          return { ok: false, message: `Invalid stdio MCP server arg for "${name}" (must be a NUL-free string)` };
        }
        args.push(arg);
      }
    }
    const env = Object.create(null) as Record<string, string>;
    if (rec['env'] !== undefined && rec['env'] !== null) {
      if (!Array.isArray(rec['env'])) {
        return { ok: false, message: `Stdio MCP server env must be an array for "${name}"` };
      }
      for (const e of rec['env'] as unknown[]) {
        const er = asRecord(e);
        if (!er || typeof er['name'] !== 'string' || typeof er['value'] !== 'string') {
          return { ok: false, message: `Invalid stdio MCP server env entry for "${name}"` };
        }
        if (isForbiddenMcpEnvName(er['name'])) {
          return { ok: false, message: `Forbidden or invalid MCP env name "${er['name'].trim()}"` };
        }
        if (er['value'].includes('\0')) {
          return { ok: false, message: `Invalid NUL byte in MCP env value for "${er['name']}"` };
        }
        env[er['name']] = er['value'];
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
  const messages = new JsonInOrder();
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
      unrefTimer(timer);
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
  ): Promise<AcpHostPermissionAnswer> => {
    const offered = req.scopes;
    // The editor knows one lasting answer: it stands for the widest one kept for this session.
    const lasting = offered?.find((s) => s !== 'once');
    const options = (req.options && req.options.length > 0 ? req.options : PERMISSION_OPTIONS).filter((o) => {
      if (!offered) return true;
      if (o.kind === 'allow_once') return offered.includes('once');
      if (o.kind === 'allow_always' || o.kind === 'reject_always') return lasting !== undefined;
      return true;
    });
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
            ...(req.changes?.length ? { content: req.changes.map((change) => ({ type: 'diff', ...change })) } : {}),
          },
          options,
        },
        req.timeoutMs ?? defaultPermissionTimeoutMs,
        req.signal,
      );
      const answer = mapPermissionOutcome(result, options);
      const picked = asRecord(asRecord(result)?.['outcome'])?.['optionId'];
      const optionId = options.find((o) => o.optionId === picked)?.optionId;
      return {
        approved: answer.approved,
        scope: answer.scope === 'session' && lasting ? lasting : answer.scope,
        ...(optionId !== undefined ? { optionId } : {}),
      };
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
        const read = messages.read(trimmed);
        parsed = read instanceof Promise ? await read : read;
      } catch {
        return;
      }
      if (disposed) return;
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
                agentInfo: { name: 'GoodVibes', version: GOODVIBES_VERSION },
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
          const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'].trim() : '';
          if (!sessionId) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'sessionId is required' } });
            return;
          }
          const parsedMcp = parseSessionMcpServers(params['mcpServers'], Boolean(handler.supportsHttpMcp));
          if (!parsedMcp.ok) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: parsedMcp.message } });
            return;
          }
          const loaded = handler.loadSession
            ? await handler.loadSession(sessionId, parsedMcp.servers, (part) => {
              if (!disposed) send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: historyUpdate(part) } });
            })
            : false;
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
          if (!sessionId || !knownSessions.has(sessionId)) {
            if (id !== undefined) {
              send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown or closed ACP session "${sessionId}"` } });
            }
            return;
          }
          // Delete from knownSessions & activePrompts BEFORE awaiting async teardown so an immediate
          // session/load + session/prompt is not blocked by the closing prompt's unwind window,
          // and stale session/update notifications are suppressed immediately.
          knownSessions.delete(sessionId);
          const active = activePrompts.get(sessionId);
          if (active) {
            active.cancelled = true;
            active.abortController.abort();
            activePrompts.delete(sessionId);
          }
          if (handler.cancelSession && active) {
            await handler.cancelSession(sessionId).catch(() => {});
          }
          if (handler.closeSession) {
            await handler.closeSession(sessionId);
          }
          if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
          return;
        }

        if (method === 'session/cancel') {
          const sessionId = String(params['sessionId'] ?? '');
          if (!sessionId || !knownSessions.has(sessionId)) {
            if (id !== undefined) {
              send({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown or closed ACP session "${sessionId}"` } });
            }
            return;
          }
          const active = activePrompts.get(sessionId);
          if (active) {
            active.cancelled = true;
            active.abortController.abort();
          }
          if (handler.cancelSession) {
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
          const read = promptText(Array.isArray(params['prompt']) ? params['prompt'] : []);
          if (!read.ok) {
            if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32602, message: read.message } });
            return;
          }
          const prompt = read.text;

          const state: ActivePromptState = {
            phase: 'running',
            cancelled: false,
            abortController: new AbortController(),
          };
          activePrompts.set(sessionId, state);

          const isPromptLive = (): boolean =>
            !disposed
            && knownSessions.has(sessionId)
            && !state.cancelled
            && !state.abortController.signal.aborted
            && activePrompts.get(sessionId) === state;

          try {
            const seenTools = new Set<string>();
            const outcome = await handler.runPrompt(
              sessionId,
              prompt,
              (delta) => {
                if (!isPromptLive()) return;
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
                if (!isPromptLive()) return;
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
                          ? { content: [{ type: 'content', content: { type: 'text', text: sanitizeDriverErrorText(tool.error) } }] }
                          : {}),
                      },
                    },
                  });
                }
              },
              {
                onThinkingDelta: (thought) => {
                  if (!isPromptLive()) return;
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

            if (id !== undefined && !disposed) {
              if (state.cancelled || state.abortController.signal.aborted || activePrompts.get(sessionId) !== state) {
                send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
              } else if (outcome && outcome.outcome === 'failed') {
                const safeError = sanitizeDriverErrorText(outcome.error);
                send({ jsonrpc: '2.0', id, error: { code: -32000, message: safeError || 'Prompt execution failed' } });
              } else if (outcome && outcome.outcome === 'cancelled') {
                send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
              } else {
                send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
              }
            }
          } finally {
            if (activePrompts.get(sessionId) === state) {
              activePrompts.delete(sessionId);
            }
          }
          return;
        }

        if (id !== undefined) {
          send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
      } catch (err) {
        if (id !== undefined) {
          try {
            send({
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: sanitizeDriverErrorText(err) },
            });
          } catch {
            // Transport write failed (e.g. broken pipe / EPIPE); never double-throw
          }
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
