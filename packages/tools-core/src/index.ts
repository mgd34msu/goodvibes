import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { z } from 'zod';
import type { RiskClass } from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { redactLocalText } from '@goodvibes/redaction';
import { assertWithinWorkspace, buildSanitizedEnv, runContained } from '@goodvibes/sandbox';

export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  readonly exposure?: ExposureTracker | undefined;
}

export interface ToolRunOutput {
  readonly ok: boolean;
  readonly output: string;
  readonly error?: string | undefined;
  readonly summary?: string | undefined;
}

export interface CoreToolDefinition<TInput = unknown> {
  readonly name: string;
  readonly riskClass: RiskClass;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  /** Human-readable activity label shown live in WebUI/Desktop/CLI (NEVER `[REDACTED]`). */
  describeActivity(input: TInput): { readonly label: string; readonly detail?: string | undefined; readonly command?: string | undefined; readonly targetPaths?: readonly string[] | undefined };
  execute(input: TInput, ctx: ToolExecutionContext): Promise<ToolRunOutput>;
}

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'target', '.next', '.turbo']);

export function createBuiltinCoreTools(): CoreToolDefinition[] {
  const readTool: CoreToolDefinition<{ path: string; startLine?: number | undefined; endLine?: number | undefined }> = {
    name: 'read',
    riskClass: 'read',
    description: 'Read a text file inside the workspace with optional 1-based line range.',
    inputSchema: z.object({
      path: z.string().min(1),
      startLine: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional(),
    }),
    describeActivity(input) {
      const range = input.startLine ? `:${input.startLine}${input.endLine ? `-${input.endLine}` : ''}` : '';
      return { label: `Reading ${input.path}${range}`, detail: `${input.path}${range}`, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const full = assertWithinWorkspace(ctx.workspaceRoot, input.path);
      const raw = readFileSync(full, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(1, input.startLine ?? 1);
      const end = Math.min(lines.length, input.endLine ?? Math.min(lines.length, start + 399));
      const body = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
      return {
        ok: true,
        output: redactLocalText(body),
        summary: `${input.path} (${end - start + 1} lines)`,
      };
    },
  };

  const writeTool: CoreToolDefinition<{ path: string; content: string }> = {
    name: 'write',
    riskClass: 'write',
    description: 'Create or overwrite a file inside the workspace.',
    inputSchema: z.object({ path: z.string().min(1), content: z.string() }),
    describeActivity(input) {
      return { label: `Writing ${input.path}`, detail: input.path, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const full = assertWithinWorkspace(ctx.workspaceRoot, input.path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, input.content, 'utf8');
      return { ok: true, output: `Wrote ${Buffer.byteLength(input.content, 'utf8')} bytes to ${input.path}`, summary: input.path };
    },
  };

  const editTool: CoreToolDefinition<{ path: string; target: string; replacement: string; replaceAll?: boolean | undefined }> = {
    name: 'edit',
    riskClass: 'write',
    description: 'Replace exact text in an existing workspace file.',
    inputSchema: z.object({
      path: z.string().min(1),
      target: z.string().min(1),
      replacement: z.string(),
      replaceAll: z.boolean().optional(),
    }),
    describeActivity(input) {
      return { label: `Editing ${input.path}`, detail: input.path, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const full = assertWithinWorkspace(ctx.workspaceRoot, input.path);
      const original = readFileSync(full, 'utf8');
      if (!original.includes(input.target)) {
        return { ok: false, output: '', error: `Target text not found in ${input.path}` };
      }
      const updated = input.replaceAll
        ? original.split(input.target).join(input.replacement)
        : original.replace(input.target, () => input.replacement);
      writeFileSync(full, updated, 'utf8');
      return { ok: true, output: `Updated ${input.path}`, summary: input.path };
    },
  };

  const execTool: CoreToolDefinition<{ command: string; cwd?: string | undefined; timeoutMs?: number | undefined }> = {
    name: 'exec',
    riskClass: 'exec',
    description: 'Execute a shell command inside the workspace through the OS sandbox.',
    inputSchema: z.object({
      command: z.string().min(1),
      cwd: z.string().optional(),
      timeoutMs: z.number().int().positive().max(600_000).optional(),
    }),
    describeActivity(input) {
      const clean = redactLocalText(input.command.replace(/\s+/g, ' ').trim());
      return { label: `Running ${clean.slice(0, 72)}`, detail: clean, command: input.command };
    },
    async execute(input, ctx) {
      const cwd = input.cwd ? assertWithinWorkspace(ctx.workspaceRoot, input.cwd) : ctx.workspaceRoot;
      const res = await runContained(['sh', '-c', input.command], {
        cwd,
        workspaceRoot: ctx.workspaceRoot,
        useBubblewrap: true,
        timeoutMs: input.timeoutMs ?? 60_000,
        signal: ctx.signal,
      });
      const combined = [
        res.stdout ? redactLocalText(res.stdout) : '',
        res.stderr ? `[stderr]\n${redactLocalText(res.stderr)}` : '',
      ].filter(Boolean).join('\n');
      if (res.exitCode !== 0 || res.timedOut) {
        return {
          ok: false,
          output: combined,
          error: res.timedOut ? 'Command timed out' : `Exited with code ${res.exitCode}`,
          summary: `exit ${res.exitCode}`,
        };
      }
      return { ok: true, output: combined || '(no output)', summary: 'exit 0' };
    },
  };

  const globTool: CoreToolDefinition<{ pattern: string; dir?: string | undefined; maxResults?: number | undefined }> = {
    name: 'glob',
    riskClass: 'read',
    description: 'Find workspace files matching a glob pattern.',
    inputSchema: z.object({
      pattern: z.string().min(1),
      dir: z.string().optional(),
      maxResults: z.number().int().positive().max(500).optional(),
    }),
    describeActivity(input) {
      return { label: `Finding ${input.pattern}`, detail: input.pattern };
    },
    async execute(input, ctx) {
      if (input.pattern.startsWith('/') || input.pattern.split(/[\\/]/).includes('..')) {
        return { ok: false, output: '', error: `Refused unsafe glob pattern "${input.pattern}"` };
      }
      const root = input.dir ? assertWithinWorkspace(ctx.workspaceRoot, input.dir) : ctx.workspaceRoot;
      const glob = new Bun.Glob(input.pattern);
      const limit = input.maxResults ?? 200;
      const matches: string[] = [];
      for await (const rel of glob.scan({ cwd: root, dot: false })) {
        if (rel.split('/').some((seg) => IGNORE_DIRS.has(seg))) continue;
        try {
          assertWithinWorkspace(ctx.workspaceRoot, join(root, rel));
        } catch {
          continue;
        }
        matches.push(rel);
        if (matches.length >= limit) break;
      }
      matches.sort();
      return { ok: true, output: matches.join('\n') || '(no matches)', summary: `${matches.length} files` };
    },
  };

  const grepTool: CoreToolDefinition<{ query: string; dir?: string | undefined; maxMatches?: number | undefined }> = {
    name: 'grep',
    riskClass: 'read',
    description: 'Search text across workspace files.',
    inputSchema: z.object({
      query: z.string().min(1),
      dir: z.string().optional(),
      maxMatches: z.number().int().positive().max(200).optional(),
    }),
    describeActivity(input) {
      return { label: `Searching "${input.query}"`, detail: input.query };
    },
    async execute(input, ctx) {
      const root = input.dir ? assertWithinWorkspace(ctx.workspaceRoot, input.dir) : ctx.workspaceRoot;
      const maxMatches = input.maxMatches ?? 100;
      const rgPath = Bun.which('rg');
      if (rgPath) {
        const res = await runContained(
          [rgPath, '-n', '--no-heading', '-F', '-m', String(maxMatches), '--', input.query, '.'],
          { cwd: root, workspaceRoot: ctx.workspaceRoot, signal: ctx.signal, timeoutMs: 15_000 },
        );
        return {
          ok: true,
          output: redactLocalText(res.stdout.trim()) || '(no matches)',
          summary: `${res.stdout ? res.stdout.trim().split('\n').length : 0} matches`,
        };
      }
      const hits: string[] = [];
      const walk = (dir: string): void => {
        if (hits.length >= maxMatches) return;
        for (const entry of readdirSync(dir)) {
          if (IGNORE_DIRS.has(entry)) continue;
          const full = join(dir, entry);
          let st: ReturnType<typeof lstatSync>;
          try {
            st = lstatSync(full);
          } catch {
            continue;
          }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) walk(full);
          else if (st.isFile() && st.size <= 512 * 1024) {
            const lines = readFileSync(full, 'utf8').split('\n');
            for (let i = 0; i < lines.length; i += 1) {
              if (lines[i]!.includes(input.query)) {
                hits.push(`${relative(root, full)}:${i + 1}:${redactLocalText(lines[i]!)}`);
                if (hits.length >= maxMatches) return;
              }
            }
          }
        }
      };
      walk(root);
      return { ok: true, output: hits.join('\n') || '(no matches)', summary: `${hits.length} matches` };
    },
  };

  const fetchTool: CoreToolDefinition<{ url: string }> = {
    name: 'fetch',
    riskClass: 'network',
    description: 'Fetch text content from an HTTP/HTTPS URL (marks session as externally exposed).',
    inputSchema: z.object({ url: z.string().url() }),
    describeActivity(input) {
      const safeUrl = redactLocalText(input.url);
      return { label: `Fetching ${safeUrl}`, detail: safeUrl };
    },
    async execute(input, ctx) {
      const parsed = new URL(input.url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, output: '', error: `Unsupported URL scheme: ${parsed.protocol}` };
      }
      ctx.exposure?.record(ctx.sessionId, 'web', parsed.origin);
      const resp = await fetch(input.url, { signal: ctx.signal });
      const text = (await resp.text()).slice(0, 64 * 1024);
      if (!resp.ok) {
        return { ok: false, output: redactLocalText(text), error: `HTTP ${resp.status}` };
      }
      return { ok: true, output: redactLocalText(text), summary: `HTTP ${resp.status} (${text.length} chars)` };
    },
  };

  return [
    readTool as CoreToolDefinition,
    writeTool as CoreToolDefinition,
    editTool as CoreToolDefinition,
    execTool as CoreToolDefinition,
    globTool as CoreToolDefinition,
    grepTool as CoreToolDefinition,
    fetchTool as CoreToolDefinition,
  ];
}

export class ToolRegistry {
  private readonly tools = new Map<string, CoreToolDefinition>();

  register(tool: CoreToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: readonly CoreToolDefinition[]): void {
    for (const tool of tools) this.register(tool);
  }

  get(name: string): CoreToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): CoreToolDefinition[] {
    return [...this.tools.values()];
  }
}

// ---------------------------------------------------------------------------
// Out-of-Process MCP / Plugin Host (stdio JSON-RPC 2.0)
// ---------------------------------------------------------------------------

export interface McpServerConfig {
  readonly id: string;
  readonly command: readonly string[];
  readonly cwd: string;
  readonly env?: Record<string, string | undefined> | undefined;
}

interface PendingRpc {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

/**
 * Crash-isolated out-of-process MCP client / plugin host speaking JSON-RPC 2.0
 * over stdio. Third-party plugins written in TS, Rust, Python, or Go plug in
 * here and every exposed tool automatically routes through GoodVibes PolicyGate.
 */
export class McpStdioPluginClient {
  private proc?: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private closed = false;

  constructor(readonly config: McpServerConfig) {}

  async start(): Promise<void> {
    if (this.proc) return;
    this.closed = false;
    const [bin, ...args] = this.config.command;
    if (!bin) throw new Error(`MCP server "${this.config.id}" command is empty`);
    const proc = Bun.spawn([bin, ...args], {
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
                if (msg.error) p.reject(new Error(msg.error.message ?? 'MCP error'));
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

  async request(method: string, params: unknown): Promise<unknown> {
    if (!this.proc) throw new Error(`MCP server "${this.config.id}" is not started`);
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc!.stdin.write(payload);
    });
  }

  async listTools(): Promise<CoreToolDefinition[]> {
    const res = (await this.request('tools/list', {})) as {
      tools?: Array<{ name: string; description?: string }>;
    };
    return (res.tools ?? []).map((t): CoreToolDefinition => ({
      name: `mcp:${this.config.id}:${t.name}`,
      riskClass: 'exec',
      description: t.description ?? `MCP tool ${t.name} from ${this.config.id}`,
      inputSchema: z.record(z.string(), z.unknown()),
      describeActivity: () => ({ label: `MCP ${this.config.id}:${t.name}`, detail: t.name }),
      execute: async (input) => {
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
