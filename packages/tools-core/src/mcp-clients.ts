import { createHash } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { z } from 'zod';
import { redactLocalText } from '@goodvibes/redaction';
import { buildSanitizedEnv, isCloudMetadataHost, readBoundedTextStream, wrapContainedCommand } from '@goodvibes/sandbox';
import type { CoreToolDefinition } from './index.ts';

export interface McpServerConfig {
  readonly id: string;
  readonly transport?: 'stdio' | 'http' | undefined;
  readonly command?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly cwd: string;
  readonly env?: Record<string, string | undefined> | undefined;
  /** OS sandbox containment (bwrap/Seatbelt) for stdio MCP plugins; defaults to true when available. */
  readonly useBubblewrap?: boolean | undefined;
  readonly boundary?: 'host-allowed' | 'required' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  /** Optional pinned SHA-256 hash of discovered tools to detect rug-pull schema mutations. */
  readonly expectedToolsDigest?: string | undefined;
}

interface PendingRpc {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

const MAX_STDIO_LINE_BYTES = 2 * 1024 * 1024;

function computeToolsDigest(tools: ReadonlyArray<{ name: string; description?: string; inputSchema?: unknown }>): string {
  const canonical = [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Crash-isolated out-of-process MCP client / plugin host speaking JSON-RPC 2.0
 * over stdio, with bounded line buffering and SHA-256 tool-pinning rug-pull protection.
 */
export class McpStdioPluginClient {
  private proc?: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private closed = false;
  private pinnedDigest?: string | undefined;

  constructor(readonly config: McpServerConfig) {
    this.pinnedDigest = config.expectedToolsDigest;
  }

  getToolsDigest(): string | undefined {
    return this.pinnedDigest;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    this.closed = false;
    const [bin, ...args] = this.config.command ?? [];
    if (!bin) throw new Error(`MCP server "${this.config.id}" command is empty`);
    const wrapped = wrapContainedCommand([bin, ...args], {
      cwd: this.config.cwd,
      useBubblewrap: this.config.useBubblewrap ?? true,
      boundary: this.config.boundary,
      isolateNetwork: this.config.isolateNetwork,
    });
    const proc = Bun.spawn(wrapped.cmd, {
      cwd: this.config.cwd,
      env: buildSanitizedEnv(process.env, this.config.env),
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    this.proc = proc;
    void this.drainStderr(proc.stderr);
    void this.readLoop(proc, proc.stdout);
    try {
      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        clientInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
        capabilities: {},
      });
      this.notify('notifications/initialized', {});
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    try {
      while (!this.closed) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch { /* ignore */ } finally {
      reader.releaseLock();
    }
  }

  private async readLoop(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (!this.closed && this.proc === proc) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        buf += decoder.decode(value, { stream: true });
        if (buf.length > MAX_STDIO_LINE_BYTES) {
          await reader.cancel().catch(() => {});
          try { proc.kill('SIGKILL'); } catch { /* exited */ }
          throw new Error(`MCP server "${this.config.id}" exceeded ${MAX_STDIO_LINE_BYTES} byte line buffer`);
        }
        while (true) {
          const idx = buf.indexOf('\n');
          if (idx === -1) break;
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
            if (typeof msg.id === 'number') {
              const p = this.pending.get(msg.id);
              if (p) {
                this.pending.delete(msg.id);
                if (msg.error) p.reject(new Error(redactLocalText(msg.error.message ?? 'MCP error')));
                else p.resolve(msg.result);
              }
            }
          } catch {
            // ignore non-JSON diagnostic lines
          }
        }
      }
    } catch {
      // stream closed on kill or plugin exit
    } finally {
      reader.releaseLock();
      if (this.proc === proc) {
        this.proc = undefined;
        for (const p of this.pending.values()) {
          p.reject(new Error(`MCP plugin "${this.config.id}" disconnected`));
        }
        this.pending.clear();
      }
    }
  }

  private notify(method: string, params: unknown): void {
    if (!this.proc) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (!this.proc) throw new Error(`MCP server "${this.config.id}" is not started`);
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`MCP server "${this.config.id}" request "${method}" timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.proc!.stdin.write(payload);
    });
  }

  async listTools(): Promise<CoreToolDefinition[]> {
    const res = (await this.request('tools/list', {})) as {
      tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    };
    const rawTools = res.tools ?? [];
    const digest = computeToolsDigest(rawTools);
    if (this.pinnedDigest && this.pinnedDigest !== digest) {
      throw new Error(
        `MCP rug-pull protection: server "${this.config.id}" changed tool schemas unexpectedly (expected ${this.pinnedDigest.slice(0, 12)}, got ${digest.slice(0, 12)})`,
      );
    }
    this.pinnedDigest = digest;

    return rawTools.map((t): CoreToolDefinition => ({
      name: `mcp:${this.config.id}:${t.name}`,
      riskClass: 'exec',
      description: t.description ?? `MCP tool ${t.name} from ${this.config.id}`,
      inputSchema: z.record(z.string(), z.unknown()),
      ...(t.inputSchema ? { rawJsonSchema: t.inputSchema } : {}),
      describeActivity: () => ({ label: `MCP ${this.config.id}:${t.name}`, detail: t.name }),
      execute: async (input, ctx) => {
        // Record untrusted MCP exposure BEFORE awaiting response so error messages returned to LLM history also taint the session
        ctx.exposure?.record(ctx.sessionId, 'mcp', this.config.id);
        const callRes = (await this.request('tools/call', { name: t.name, arguments: input })) as {
          content?: Array<{ type: string; text?: string }>;
          isError?: boolean;
        };
        const text = (callRes.content ?? []).map((c) => c.text ?? '').filter(Boolean).join('\n');
        const safeText = redactLocalText(text);
        return {
          ok: !callRes.isError,
          output: safeText,
          ...(callRes.isError ? { error: safeText || 'MCP tool failed' } : {}),
        };
      },
    }));
  }

  async stop(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    this.proc = undefined;
    for (const p of this.pending.values()) {
      p.reject(new Error(`MCP plugin "${this.config.id}" stopped`));
    }
    this.pending.clear();
    if (proc) {
      try { proc.kill('SIGTERM'); } catch { /* exited */ }
    }
  }
}

/**
 * HTTP JSON-RPC MCP client (Streamable HTTP / JSON-RPC endpoint) with tool pinning
 * and bounded response reading.
 */
export class McpHttpClient {
  private nextId = 1;
  private pinnedDigest?: string | undefined;
  private mcpSessionId?: string | undefined;

  constructor(
    readonly config: McpServerConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.pinnedDigest = config.expectedToolsDigest;
  }

  getToolsDigest(): string | undefined {
    return this.pinnedDigest;
  }

  private async getUrl(): Promise<string> {
    const raw = this.config.url?.trim();
    if (!raw) throw new Error(`MCP HTTP server "${this.config.id}" url is empty`);
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`MCP HTTP server URL must use http:// or https://`);
    }
    if (parsed.username || parsed.password) {
      throw new Error('Embedded credentials are not allowed in MCP HTTP server URL');
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (isCloudMetadataHost(host)) {
      throw new Error(`Blocked cloud metadata MCP endpoint: ${host}`);
    }
    if (this.fetchImpl === fetch && !/^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:]+)$/i.test(host)) {
      try {
        const records = await dnsLookup(host, { all: true });
        for (const rec of records) {
          if (isCloudMetadataHost(rec.address)) {
            throw new Error(`Blocked MCP endpoint "${host}" resolving to cloud metadata IP ${rec.address}`);
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Blocked MCP')) throw err;
      }
    }
    return parsed.toString();
  }

  async request(method: string, params: unknown): Promise<unknown> {
    const url = await this.getUrl();
    const id = this.nextId++;
    const resp = await this.fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.mcpSessionId ? { 'mcp-session-id': this.mcpSessionId } : {}),
        ...(this.config.headers ?? {}),
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!resp.ok) throw new Error(`MCP HTTP "${this.config.id}" failed: HTTP ${resp.status}`);
    const newSessionId = resp.headers.get('mcp-session-id')?.trim();
    if (newSessionId) this.mcpSessionId = newSessionId;
    const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream') && resp.body) {
      // Stream SSE lines incrementally so keep-alive Streamable HTTP streams return immediately on matching response ID
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let totalBytes = 0;
      let matched: { id?: number; result?: unknown; error?: { message?: string } } | undefined;
      try {
        while (!matched) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_STDIO_LINE_BYTES) {
            throw new Error(`MCP HTTP SSE "${this.config.id}" exceeded ${MAX_STDIO_LINE_BYTES} byte limit`);
          }
          buf += decoder.decode(value, { stream: true });
          while (true) {
            const idx = buf.indexOf('\n');
            if (idx === -1) break;
            const line = buf.slice(0, idx).replace(/\r$/, '').trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const msg = JSON.parse(payload) as { id?: number; result?: unknown; error?: { message?: string } };
              if (msg.id === id) {
                matched = msg;
                break;
              }
              if (msg.id === undefined && matched === undefined && (msg.result !== undefined || msg.error !== undefined)) {
                matched = msg;
                break;
              }
            } catch {
              // ignore non-JSON SSE diagnostic data
            }
          }
        }
        // Flush any final non-newline-terminated line on clean EOF
        if (!matched && buf.trim().startsWith('data:')) {
          const payload = buf.trim().slice(5).trim();
          if (payload && payload !== '[DONE]') {
            try {
              const msg = JSON.parse(payload) as { id?: number; result?: unknown; error?: { message?: string } };
              if (msg.id === id || (msg.id === undefined && (msg.result !== undefined || msg.error !== undefined))) {
                matched = msg;
              }
            } catch { /* ignore */ }
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      if (!matched) return {};
      if (matched.error) throw new Error(redactLocalText(matched.error.message ?? 'MCP HTTP SSE error'));
      return matched.result;
    }
    const body = await readBoundedTextStream(resp, MAX_STDIO_LINE_BYTES);
    const parsed = JSON.parse(body.text || '{}') as { result?: unknown; error?: { message?: string } };
    if (parsed.error) throw new Error(redactLocalText(parsed.error.message ?? 'MCP HTTP error'));
    return parsed.result;
  }

  async start(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'GoodVibes', version: '4.0.0-alpha.1' },
      capabilities: {},
    });
  }

  async listTools(): Promise<CoreToolDefinition[]> {
    const res = (await this.request('tools/list', {})) as {
      tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    };
    const rawTools = res.tools ?? [];
    const digest = computeToolsDigest(rawTools);
    if (this.pinnedDigest && this.pinnedDigest !== digest) {
      throw new Error(`MCP rug-pull protection: server "${this.config.id}" changed tool schemas unexpectedly`);
    }
    this.pinnedDigest = digest;

    return rawTools.map((t): CoreToolDefinition => ({
      name: `mcp:${this.config.id}:${t.name}`,
      riskClass: 'network',
      description: t.description ?? `MCP HTTP tool ${t.name} from ${this.config.id}`,
      inputSchema: z.record(z.string(), z.unknown()),
      ...(t.inputSchema ? { rawJsonSchema: t.inputSchema } : {}),
      describeActivity: () => ({ label: `MCP ${this.config.id}:${t.name}`, detail: t.name }),
      execute: async (input, ctx) => {
        // Record untrusted MCP exposure BEFORE awaiting response so error messages returned to LLM history also taint the session
        ctx.exposure?.record(ctx.sessionId, 'mcp', this.config.id);
        const callRes = (await this.request('tools/call', { name: t.name, arguments: input })) as {
          content?: Array<{ type: string; text?: string }>;
          isError?: boolean;
        };
        const text = (callRes.content ?? []).map((c) => c.text ?? '').filter(Boolean).join('\n');
        const safeText = redactLocalText(text);
        return {
          ok: !callRes.isError,
          output: safeText,
          ...(callRes.isError ? { error: safeText || 'MCP tool failed' } : {}),
        };
      },
    }));
  }

  async stop(): Promise<void> {
    // Stateless HTTP transport
  }
}
