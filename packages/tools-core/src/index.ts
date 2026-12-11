import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { lookup as dnsLookup } from 'node:dns/promises';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ModuleToolRegistration, RiskClass } from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertWithinWorkspace,
  buildSanitizedEnv,
  fetchSafePublicText,
  isCloudMetadataHost,
  readBoundedTextStream,
  runContained,
  wrapContainedCommand,
} from '@goodvibes/sandbox';
import { jsonSchemaToGeminiSchema, zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';

export { jsonSchemaToGeminiSchema, zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
export {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  fetchSafePublicText,
  isCloudMetadataHost,
  isRestrictedHost,
  readBoundedTextStream,
} from '@goodvibes/sandbox';
export { McpHttpClient, McpStdioPluginClient, type McpServerConfig } from './mcp-clients.ts';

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
  /** Optional explicit JSON Schema (e.g. from MCP servers) overriding Zod conversion. */
  readonly rawJsonSchema?: JsonSchemaObject | undefined;
  /** Human-readable activity label shown live in WebUI/Desktop/CLI (NEVER `[REDACTED]`). */
  describeActivity(input: TInput): { readonly label: string; readonly detail?: string | undefined; readonly command?: string | undefined; readonly targetPaths?: readonly string[] | undefined };
  execute(input: TInput, ctx: ToolExecutionContext): Promise<ToolRunOutput>;
}

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'target', '.next', '.turbo', '.goodvibes']);
const MAX_UNDO_PER_SESSION = 50;

interface UndoEntry {
  readonly path: string;
  readonly previousContent: string | null;
  readonly savedAt: number;
}

interface TodoItem {
  readonly id: string;
  readonly text: string;
  readonly status: 'pending' | 'in_progress' | 'done';
}

interface BackgroundProcessRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly command: string;
  readonly cwd: string;
  readonly startedAt: number;
  readonly proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  output: string;
  exitCode: number | null;
}

const activeBgProcessesGlobal = new Set<BackgroundProcessRecord>();

/** Terminate all spawned background tool processes cleanly (e.g. on daemon shutdown). */
export function stopAllBackgroundProcesses(): void {
  for (const rec of activeBgProcessesGlobal) {
    try { rec.proc.kill('SIGTERM'); } catch { /* exited */ }
  }
  activeBgProcessesGlobal.clear();
}

const SYMBOL_LINE_RE = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const\s+[A-Za-z_]\w*\s*=\s*(?:async\s+)?\(|pub\s+(?:fn|struct|enum|trait)|fn\s+|def\s+|func\s+)/;

function stripHtmlTagsLinear(html: string): string {
  let out = '';
  let inTag = false;
  for (let i = 0; i < html.length; i += 1) {
    const ch = html[i]!;
    if (ch === '<') inTag = true;
    else if (ch === '>') { inTag = false; out += ' '; }
    else if (!inTag) out += ch;
  }
  return out.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
}

export interface DelegateToolRequest {
  readonly parentSessionId: string;
  readonly title: string;
  readonly prompt: string;
  readonly driverId?: string | undefined;
  readonly model?: string | undefined;
}

export interface DelegateToolResponse {
  readonly sessionId: string;
  readonly status: string;
  readonly summary?: string | undefined;
}

export function createBuiltinCoreTools(options?: {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly onDelegate?: ((req: DelegateToolRequest) => Promise<DelegateToolResponse>) | undefined;
}): CoreToolDefinition[] {
  const env = options?.env ?? process.env;
  const secretResolver = options?.secretResolver;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const lookupSecret = (key: string): string | undefined => secretResolver?.(key)?.trim() || env[key]?.trim() || undefined;

  const undoStacks = new Map<string, UndoEntry[]>();
  const todoLists = new Map<string, TodoItem[]>();
  const bgProcesses = new Map<string, BackgroundProcessRecord>();

  const pushUndo = (sessionId: string, absPath: string): void => {
    const stack = undoStacks.get(sessionId) ?? [];
    const prev = existsSync(absPath) ? readFileSync(absPath, 'utf8') : null;
    stack.push({ path: absPath, previousContent: prev, savedAt: Date.now() });
    if (stack.length > MAX_UNDO_PER_SESSION) stack.shift();
    undoStacks.set(sessionId, stack);
  };

  const IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
  };
  const MAX_IMAGE_READ_BYTES = 10 * 1024 * 1024;

  const readTool: CoreToolDefinition<{ path: string; startLine?: number | undefined; endLine?: number | undefined }> = {
    name: 'read',
    riskClass: 'read',
    description: 'Read a text file (with optional 1-based line range) or image file (png/jpg/webp/gif as base64 data URI) inside the workspace.',
    inputSchema: z.object({
      path: z.string().min(1).describe('Workspace-relative or workspace-contained file path'),
      startLine: z.number().int().positive().optional().describe('1-based starting line number'),
      endLine: z.number().int().positive().optional().describe('1-based inclusive ending line number'),
    }),
    describeActivity(input) {
      const range = input.startLine ? `:${input.startLine}${input.endLine ? `-${input.endLine}` : ''}` : '';
      return { label: `Reading ${input.path}${range}`, detail: `${input.path}${range}`, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const full = assertWithinWorkspace(ctx.workspaceRoot, input.path);
      const extMatch = /\.[a-z0-9]+$/i.exec(full);
      const mime = extMatch ? IMAGE_MIME_BY_EXT[extMatch[0].toLowerCase()] : undefined;
      if (mime) {
        const st = lstatSync(full);
        if (st.size > MAX_IMAGE_READ_BYTES) {
          return { ok: false, output: '', error: `Image exceeds ${MAX_IMAGE_READ_BYTES} byte limit` };
        }
        const b64 = readFileSync(full).toString('base64');
        return {
          ok: true,
          output: `data:${mime};base64,${b64}`,
          summary: `${input.path} (${mime}, ${st.size} bytes)`,
        };
      }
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
    description: 'Create or overwrite a file inside the workspace (snapshots previous content for undo_edit).',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      content: z.string().describe('Full text content to write'),
    }),
    describeActivity(input) {
      return { label: `Writing ${input.path}`, detail: input.path, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const full = assertWithinWorkspace(ctx.workspaceRoot, input.path);
      pushUndo(ctx.sessionId, full);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, input.content, 'utf8');
      return { ok: true, output: `Wrote ${Buffer.byteLength(input.content, 'utf8')} bytes to ${input.path}`, summary: input.path };
    },
  };

  const editTool: CoreToolDefinition<{ path: string; target: string; replacement: string; replaceAll?: boolean | undefined }> = {
    name: 'edit',
    riskClass: 'write',
    description: 'Replace exact text in an existing workspace file. Refuses ambiguous multi-match targets unless replaceAll=true.',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      target: z.string().min(1).describe('Exact existing text to find'),
      replacement: z.string().describe('Replacement text'),
      replaceAll: z.boolean().optional().describe('Set true to replace all occurrences when target appears multiple times'),
    }),
    describeActivity(input) {
      return { label: `Editing ${input.path}`, detail: input.path, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const full = assertWithinWorkspace(ctx.workspaceRoot, input.path);
      const original = readFileSync(full, 'utf8');
      const parts = original.split(input.target);
      const count = parts.length - 1;
      if (count === 0) {
        return { ok: false, output: '', error: `Target text not found in ${input.path}` };
      }
      if (count > 1 && !input.replaceAll) {
        return {
          ok: false,
          output: '',
          error: `Ambiguous edit: target matched ${count} occurrences in ${input.path}. Include more surrounding context or pass replaceAll: true.`,
        };
      }
      pushUndo(ctx.sessionId, full);
      const updated = input.replaceAll
        ? parts.join(input.replacement)
        : original.replace(input.target, () => input.replacement);
      writeFileSync(full, updated, 'utf8');
      return { ok: true, output: `Updated ${input.path} (${count} replacement${count === 1 ? '' : 's'})`, summary: input.path };
    },
  };

  const multiEditTool: CoreToolDefinition<{
    path: string;
    edits: Array<{ target: string; replacement: string; replaceAll?: boolean | undefined }>;
  }> = {
    name: 'multi_edit',
    riskClass: 'write',
    description: 'Atomically apply multiple exact text edits to a single workspace file (rolls back if any edit fails).',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      edits: z.array(z.object({
        target: z.string().min(1),
        replacement: z.string(),
        replaceAll: z.boolean().optional(),
      })).min(1).describe('Ordered list of edits to apply atomically'),
    }),
    describeActivity(input) {
      return { label: `Editing ${input.path} (${input.edits.length} hunks)`, detail: input.path, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const full = assertWithinWorkspace(ctx.workspaceRoot, input.path);
      const original = readFileSync(full, 'utf8');
      let working = original;
      for (let i = 0; i < input.edits.length; i += 1) {
        const e = input.edits[i]!;
        const parts = working.split(e.target);
        const count = parts.length - 1;
        if (count === 0) {
          return { ok: false, output: '', error: `Edit #${i + 1} target not found in ${input.path}; no edits applied.` };
        }
        if (count > 1 && !e.replaceAll) {
          return { ok: false, output: '', error: `Edit #${i + 1} matched ${count} times in ${input.path}; add context or set replaceAll.` };
        }
        working = e.replaceAll ? parts.join(e.replacement) : working.replace(e.target, () => e.replacement);
      }
      pushUndo(ctx.sessionId, full);
      writeFileSync(full, working, 'utf8');
      return { ok: true, output: `Applied ${input.edits.length} edits to ${input.path}`, summary: `${input.path} (${input.edits.length} edits)` };
    },
  };

  const undoEditTool: CoreToolDefinition<{ path?: string | undefined }> = {
    name: 'undo_edit',
    riskClass: 'write',
    description: 'Restore the most recent pre-edit snapshot for a file (or the last edited file in this session).',
    inputSchema: z.object({
      path: z.string().optional().describe('Optional workspace file path to restore; defaults to most recently edited file'),
    }),
    describeActivity(input) {
      return { label: `Undoing edit${input.path ? ` on ${input.path}` : ''}`, detail: input.path };
    },
    async execute(input, ctx) {
      const stack = undoStacks.get(ctx.sessionId);
      if (!stack || stack.length === 0) {
        return { ok: false, output: '', error: 'No edit snapshots available to undo in this session.' };
      }
      const wanted = input.path ? assertWithinWorkspace(ctx.workspaceRoot, input.path) : undefined;
      let idx = stack.length - 1;
      if (wanted) {
        while (idx >= 0 && stack[idx]!.path !== wanted) idx -= 1;
      }
      if (idx < 0) return { ok: false, output: '', error: `No undo snapshot found for ${input.path}` };
      const [entry] = stack.splice(idx, 1);
      if (entry!.previousContent === null) {
        return { ok: false, output: '', error: `File ${relative(ctx.workspaceRoot, entry!.path)} did not exist before write; delete manually if desired.` };
      }
      writeFileSync(entry!.path, entry!.previousContent, 'utf8');
      const rel = relative(ctx.workspaceRoot, entry!.path);
      return { ok: true, output: `Restored previous content of ${rel}`, summary: rel };
    },
  };

  const execTool: CoreToolDefinition<{ command: string; cwd?: string | undefined; timeoutMs?: number | undefined; requireSandbox?: boolean | undefined }> = {
    name: 'exec',
    riskClass: 'exec',
    description: 'Execute a shell command inside the workspace through the OS sandbox (bwrap on Linux, Seatbelt on macOS).',
    inputSchema: z.object({
      command: z.string().min(1).describe('Shell command to execute'),
      cwd: z.string().optional().describe('Optional working directory inside workspace'),
      timeoutMs: z.number().int().positive().max(600_000).optional().describe('Timeout in milliseconds (default 60000)'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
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
        ...(input.requireSandbox ? { boundary: 'required' as const } : {}),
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
      pattern: z.string().min(1).describe('Glob pattern such as "**/*.ts"'),
      dir: z.string().optional().describe('Optional subdirectory inside workspace'),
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

  const grepTool: CoreToolDefinition<{ query: string; dir?: string | undefined; regex?: boolean | undefined; glob?: string | undefined; maxMatches?: number | undefined }> = {
    name: 'grep',
    riskClass: 'read',
    description: 'Search text or regex across workspace files with optional glob filter.',
    inputSchema: z.object({
      query: z.string().min(1).describe('Text or regular expression to search for'),
      dir: z.string().optional().describe('Subdirectory inside workspace'),
      regex: z.boolean().optional().describe('Treat query as a regular expression (default false = fixed string)'),
      glob: z.string().optional().describe('Optional file glob filter, e.g. "*.ts"'),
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
        const rgArgs = [rgPath, '-n', '--no-heading', '-m', String(maxMatches)];
        if (!input.regex) rgArgs.push('-F');
        if (input.glob && !input.glob.startsWith('-') && !input.glob.includes('..')) {
          rgArgs.push('--glob', input.glob);
        }
        rgArgs.push('--', input.query, '.');
        const res = await runContained(rgArgs, { cwd: root, workspaceRoot: ctx.workspaceRoot, signal: ctx.signal, timeoutMs: 15_000 });
        if (res.timedOut) {
          return { ok: false, output: '', error: 'grep search timed out' };
        }
        // ripgrep exit 0 = matches found, exit 1 = no matches, exit >= 2 = syntax/IO error
        if (res.exitCode >= 2) {
          return { ok: false, output: '', error: redactLocalText(res.stderr.trim() || `rg failed with exit code ${res.exitCode}`) };
        }
        const rawLines = res.stdout.trim() ? res.stdout.trim().split('\n') : [];
        const capped = rawLines.slice(0, maxMatches);
        return {
          ok: true,
          output: redactLocalText(capped.join('\n')) || '(no matches)',
          summary: `${capped.length} matches${rawLines.length > maxMatches ? ` (capped at ${maxMatches})` : ''}`,
        };
      }
      const matcher = input.regex ? new RegExp(input.query) : null;
      const fileGlob = input.glob ? new Bun.Glob(input.glob) : null;
      const hits: string[] = [];
      const walk = (dir: string): void => {
        if (hits.length >= maxMatches) return;
        for (const entry of readdirSync(dir)) {
          if (IGNORE_DIRS.has(entry)) continue;
          const full = join(dir, entry);
          let st: ReturnType<typeof lstatSync>;
          try { st = lstatSync(full); } catch { continue; }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) walk(full);
          else if (st.isFile() && st.size <= 512 * 1024) {
            const rel = relative(root, full);
            if (fileGlob && !fileGlob.match(rel) && !fileGlob.match(entry)) continue;
            const lines = readFileSync(full, 'utf8').split('\n');
            for (let i = 0; i < lines.length; i += 1) {
              const line = lines[i]!;
              if (matcher ? matcher.test(line) : line.includes(input.query)) {
                hits.push(`${rel}:${i + 1}:${redactLocalText(line)}`);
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
    description: 'Fetch text content from a public HTTP/HTTPS URL (SSRF-protected, bounded read, marks session exposed).',
    inputSchema: z.object({ url: z.string().url().describe('Public HTTP or HTTPS URL') }),
    describeActivity(input) {
      const safeUrl = redactLocalText(input.url);
      return { label: `Fetching ${safeUrl}`, detail: safeUrl };
    },
    async execute(input, ctx) {
      const res = await fetchSafePublicText(input.url, { signal: ctx.signal, maxBytes: 128 * 1024, fetchImpl });
      ctx.exposure?.record(ctx.sessionId, 'web', new URL(res.finalUrl).origin);
      const safe = redactLocalText(res.text);
      if (!res.ok) {
        return { ok: false, output: safe, error: `HTTP ${res.status}` };
      }
      return { ok: true, output: safe, summary: `HTTP ${res.status} (${safe.length} chars${res.truncated ? ', truncated' : ''})` };
    },
  };

  const webSearchTool: CoreToolDefinition<{ query: string; maxResults?: number | undefined }> = {
    name: 'web_search',
    riskClass: 'network',
    description: 'Search the web using configured Brave, Tavily, SearXNG, or DuckDuckGo HTML search (marks session exposed).',
    inputSchema: z.object({
      query: z.string().trim().min(1).describe('Search query'),
      maxResults: z.number().int().min(1).max(15).optional(),
    }),
    describeActivity(input) {
      return { label: `Searching web: ${input.query.slice(0, 64)}`, detail: input.query };
    },
    async execute(input, ctx) {
      const limit = input.maxResults ?? 6;
      const braveKey = lookupSecret('BRAVE_API_KEY') ?? lookupSecret('BRAVE_SEARCH_API_KEY');
      const tavilyKey = lookupSecret('TAVILY_API_KEY');
      const searxngUrl = lookupSecret('SEARXNG_URL');

      if (braveKey) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', 'api.search.brave.com');
        const resp = await fetchImpl(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(input.query)}&count=${limit}`, {
          redirect: 'error',
          headers: { 'X-Subscription-Token': braveKey, accept: 'application/json' },
          signal: ctx.signal,
        });
        if (!resp.ok) return { ok: false, output: '', error: `Brave Search failed: HTTP ${resp.status}` };
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsed = JSON.parse(body.text || '{}') as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
        const rows = (parsed.web?.results ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${r.description ?? ''}`);
        return { ok: true, output: redactLocalText(rows.join('\n\n') || '(no results)', [braveKey]), summary: `${rows.length} results` };
      }

      if (tavilyKey) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', 'api.tavily.com');
        const resp = await fetchImpl('https://api.tavily.com/search', {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: ctx.signal,
          body: JSON.stringify({ api_key: tavilyKey, query: input.query, max_results: limit }),
        });
        if (!resp.ok) return { ok: false, output: '', error: `Tavily Search failed: HTTP ${resp.status}` };
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsed = JSON.parse(body.text || '{}') as { results?: Array<{ title?: string; url?: string; content?: string }> };
        const rows = (parsed.results ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${r.content ?? ''}`);
        return { ok: true, output: redactLocalText(rows.join('\n\n') || '(no results)', [tavilyKey]), summary: `${rows.length} results` };
      }

      if (searxngUrl) {
        let parsedBase: URL;
        try {
          parsedBase = new URL(searxngUrl);
        } catch {
          return { ok: false, output: '', error: 'Invalid SEARXNG_URL format' };
        }
        if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
          return { ok: false, output: '', error: 'SEARXNG_URL must use http:// or https://' };
        }
        if (parsedBase.username || parsedBase.password) {
          return { ok: false, output: '', error: 'Embedded credentials are not allowed in SEARXNG_URL' };
        }
        const host = parsedBase.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
        if (isCloudMetadataHost(host)) {
          return { ok: false, output: '', error: `Blocked cloud metadata SearXNG host: ${host}` };
        }
        if (fetchImpl === fetch && !/^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:]+)$/i.test(host)) {
          try {
            const recs = await dnsLookup(host, { all: true });
            for (const rec of recs) {
              if (isCloudMetadataHost(rec.address)) {
                return { ok: false, output: '', error: `Blocked SearXNG host "${host}" resolving to cloud metadata IP` };
              }
            }
          } catch {
            // Let fetch handle DNS resolution failure
          }
        }
        const endpointUrl = new URL('search', parsedBase.href.endsWith('/') ? parsedBase.href : `${parsedBase.href}/`);
        endpointUrl.searchParams.set('q', input.query);
        endpointUrl.searchParams.set('format', 'json');
        ctx.exposure?.record(ctx.sessionId, 'web-search', parsedBase.origin);
        const resp = await fetchImpl(endpointUrl.toString(), {
          redirect: 'error',
          headers: { accept: 'application/json' },
          signal: ctx.signal,
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `SearXNG search failed: HTTP ${resp.status}` };
        }
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsed = JSON.parse(body.text || '{}') as { results?: Array<{ title?: string; url?: string; content?: string }> };
        const rows = (parsed.results ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${r.content ?? ''}`);
        const extraRedactions = parsedBase.search ? [searxngUrl, parsedBase.search] : [searxngUrl];
        return { ok: true, output: redactLocalText(rows.join('\n\n') || '(no results)', extraRedactions), summary: `${rows.length} results` };
      }

      // Default zero-key DuckDuckGo HTML fallback
      const ddg = await fetchSafePublicText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(input.query)}`, {
        signal: ctx.signal,
        maxBytes: 256 * 1024,
        fetchImpl,
      });
      ctx.exposure?.record(ctx.sessionId, 'web-search', 'html.duckduckgo.com');
      if (!ddg.ok) return { ok: false, output: '', error: `Web search failed: HTTP ${ddg.status}` };
      const hits: string[] = [];
      const linkRe = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let match: RegExpExecArray | null;
      while ((match = linkRe.exec(ddg.text)) !== null && hits.length < limit) {
        const href = match[1] ?? '';
        const title = stripHtmlTagsLinear(match[2] ?? '');
        hits.push(`${hits.length + 1}. ${title}\n   ${href}`);
      }
      return { ok: true, output: redactLocalText(hits.join('\n\n') || '(no results)'), summary: `${hits.length} results` };
    },
  };

  const repoMapTool: CoreToolDefinition<{ dir?: string | undefined; maxFiles?: number | undefined }> = {
    name: 'repo_map',
    riskClass: 'read',
    description: 'Generate a concise code map of workspace files and exported/top-level symbols (TS/JS/Rust/Python/Go).',
    inputSchema: z.object({
      dir: z.string().optional().describe('Subdirectory inside workspace'),
      maxFiles: z.number().int().min(1).max(200).optional(),
    }),
    describeActivity(input) {
      return { label: `Mapping repository${input.dir ? ` (${input.dir})` : ''}`, detail: input.dir ?? '.' };
    },
    async execute(input, ctx) {
      const root = input.dir ? assertWithinWorkspace(ctx.workspaceRoot, input.dir) : ctx.workspaceRoot;
      const maxFiles = input.maxFiles ?? 80;
      const entries: string[] = [];
      const walk = (dir: string): void => {
        if (entries.length >= maxFiles) return;
        for (const name of readdirSync(dir).sort()) {
          if (IGNORE_DIRS.has(name)) continue;
          const full = join(dir, name);
          let st: ReturnType<typeof lstatSync>;
          try { st = lstatSync(full); } catch { continue; }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) walk(full);
          else if (st.isFile() && st.size <= 256 * 1024 && /\.(?:ts|tsx|js|jsx|rs|py|go)$/.test(name)) {
            const rel = relative(root, full);
            const syms = readFileSync(full, 'utf8')
              .split('\n')
              .map((line, i) => ({ line: line.trim(), num: i + 1 }))
              .filter((l) => SYMBOL_LINE_RE.test(l.line))
              .slice(0, 12)
              .map((l) => `  L${l.num}: ${l.line.slice(0, 100)}`);
            entries.push(syms.length > 0 ? `${rel}\n${syms.join('\n')}` : rel);
            if (entries.length >= maxFiles) return;
          }
        }
      };
      walk(root);
      return { ok: true, output: redactLocalText(entries.join('\n') || '(no source files found)'), summary: `${entries.length} files mapped` };
    },
  };

  const todoTool: CoreToolDefinition<{ action: 'list' | 'set'; items?: Array<{ id?: string | undefined; text: string; status: 'pending' | 'in_progress' | 'done' }> | undefined }> = {
    name: 'todo',
    riskClass: 'read',
    description: 'Read or update the structured task/work-plan checklist for the current session.',
    inputSchema: z.object({
      action: z.enum(['list', 'set']).describe('Read or replace the session checklist'),
      items: z.array(z.object({
        id: z.string().optional(),
        text: z.string().min(1),
        status: z.enum(['pending', 'in_progress', 'done']),
      })).optional(),
    }),
    describeActivity(input) {
      return { label: input.action === 'set' ? `Updating plan (${input.items?.length ?? 0} items)` : 'Reading work plan' };
    },
    async execute(input, ctx) {
      if (input.action === 'set') {
        const items: TodoItem[] = (input.items ?? []).map((it, idx) => ({
          id: it.id?.trim() || `t_${idx + 1}`,
          text: redactLocalText(it.text.trim()),
          status: it.status,
        }));
        todoLists.set(ctx.sessionId, items);
      }
      const list = todoLists.get(ctx.sessionId) ?? [];
      const formatted = list.map((it) => `[${it.status === 'done' ? 'x' : it.status === 'in_progress' ? '~' : ' '}] ${it.id}: ${it.text}`).join('\n');
      return { ok: true, output: formatted || '(empty work plan)', summary: `${list.length} items` };
    },
  };

  const artifactsTool: CoreToolDefinition<{ action: 'write' | 'read' | 'list'; name?: string | undefined; content?: string | undefined }> = {
    name: 'artifacts',
    riskClass: 'write',
    description: 'Write, read, or list structured session artifacts under .goodvibes-artifacts/ inside the workspace.',
    inputSchema: z.object({
      action: z.enum(['write', 'read', 'list']),
      name: z.string().optional().describe('Artifact filename (letters, numbers, ., _, -)'),
      content: z.string().optional(),
    }),
    describeActivity(input) {
      return { label: `Artifact ${input.action}${input.name ? ` ${input.name}` : ''}`, detail: input.name };
    },
    async execute(input, ctx) {
      const dir = assertWithinWorkspace(ctx.workspaceRoot, '.goodvibes-artifacts');
      if (input.action === 'list') {
        if (!existsSync(dir)) return { ok: true, output: '(no artifacts)', summary: '0 artifacts' };
        const files = readdirSync(dir).sort();
        return { ok: true, output: files.join('\n') || '(no artifacts)', summary: `${files.length} artifacts` };
      }
      const safeName = input.name?.trim() ?? '';
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(safeName) || safeName === '.' || safeName === '..') {
        return { ok: false, output: '', error: 'Invalid artifact filename' };
      }
      const target = assertWithinWorkspace(ctx.workspaceRoot, join('.goodvibes-artifacts', safeName));
      if (input.action === 'read') {
        if (!existsSync(target)) return { ok: false, output: '', error: `Artifact not found: ${safeName}` };
        return { ok: true, output: redactLocalText(readFileSync(target, 'utf8')), summary: safeName };
      }
      mkdirSync(dir, { recursive: true });
      writeFileSync(target, input.content ?? '', 'utf8');
      return { ok: true, output: `Saved artifact .goodvibes-artifacts/${safeName}`, summary: safeName };
    },
  };

  const bgExecTool: CoreToolDefinition<{ action: 'start' | 'list' | 'output' | 'stop'; command?: string | undefined; id?: string | undefined }> = {
    name: 'bg_exec',
    riskClass: 'exec',
    description: 'Start, list, read output of, or stop background workspace processes (dev servers, watchers, long builds).',
    inputSchema: z.object({
      action: z.enum(['start', 'list', 'output', 'stop']),
      command: z.string().optional().describe('Shell command when action="start"'),
      id: z.string().optional().describe('Background process ID for action="output" or "stop"'),
    }),
    describeActivity(input) {
      return {
        label: input.action === 'start' ? `Starting background: ${redactLocalText(input.command ?? '').slice(0, 56)}` : `Background process: ${input.action}`,
        ...(input.command ? { command: input.command } : {}),
      };
    },
    async execute(input, ctx) {
      if (input.action === 'list') {
        const owned = [...bgProcesses.values()].filter((p) => p.sessionId === ctx.sessionId);
        const lines = owned.map((p) => `${p.id} [${p.exitCode === null ? 'running' : `exit ${p.exitCode}`}] ${redactLocalText(p.command)}`);
        return { ok: true, output: lines.join('\n') || '(no background processes)', summary: `${lines.length} processes` };
      }
      if (input.action === 'output') {
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        return { ok: true, output: redactLocalText(rec.output) || '(no output yet)', summary: rec.exitCode === null ? 'running' : `exit ${rec.exitCode}` };
      }
      if (input.action === 'stop') {
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        try { rec.proc.kill('SIGTERM'); } catch { /* exited */ }
        bgProcesses.delete(rec.id);
        activeBgProcessesGlobal.delete(rec);
        return { ok: true, output: `Stopped background process ${rec.id}`, summary: rec.id };
      }
      const cmd = input.command?.trim();
      if (!cmd) return { ok: false, output: '', error: 'command is required when action="start"' };
      const ownedCount = [...bgProcesses.values()].filter((p) => p.sessionId === ctx.sessionId).length;
      if (ownedCount >= 8) {
        return { ok: false, output: '', error: 'Maximum concurrent background processes (8) reached for this session; stop one first.' };
      }
      const id = `bg_${randomUUID().slice(0, 8)}`;
      const wrapped = wrapContainedCommand(['sh', '-c', cmd], { cwd: ctx.workspaceRoot, useBubblewrap: true });
      const proc = Bun.spawn(wrapped.cmd, {
        cwd: ctx.workspaceRoot,
        env: buildSanitizedEnv(process.env),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const rec: BackgroundProcessRecord = {
        id,
        sessionId: ctx.sessionId,
        command: cmd,
        cwd: ctx.workspaceRoot,
        startedAt: Date.now(),
        proc,
        output: '',
        exitCode: null,
      };
      bgProcesses.set(id, rec);
      activeBgProcessesGlobal.add(rec);
      const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        const reader = stream.getReader();
        const dec = new TextDecoder();
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              rec.output = (rec.output + dec.decode(value, { stream: true })).slice(-64 * 1024);
            }
          }
        } catch { /* ignore */ } finally {
          reader.releaseLock();
        }
      };
      void pump(proc.stdout);
      void pump(proc.stderr);
      void proc.exited.then((code) => {
        rec.exitCode = code;
        activeBgProcessesGlobal.delete(rec);
      });
      return { ok: true, output: `Started background process ${id} (${wrapped.sandboxBackend})`, summary: id };
    },
  };

  const delegateTool: CoreToolDefinition<{ title: string; prompt: string; driverId?: string | undefined; model?: string | undefined }> = {
    name: 'delegate',
    riskClass: 'exec',
    description: 'Spawn an isolated child subagent session in the Fleet tree to run a parallel or specialized task.',
    inputSchema: z.object({
      title: z.string().trim().min(1).max(120).describe('Short descriptive role or task title for the subagent'),
      prompt: z.string().trim().min(1).describe('Full instructions for the child subagent'),
      driverId: z.string().optional().describe('Optional driver override (native, claude-code, codex, opencode, muse, acp)'),
      model: z.string().optional().describe('Optional model override for the child subagent'),
    }),
    describeActivity(input) {
      return { label: `Delegating subagent: ${redactLocalText(input.title).slice(0, 64)}`, detail: input.driverId ?? 'native' };
    },
    async execute(input, ctx) {
      if (!options?.onDelegate) {
        return { ok: false, output: '', error: 'Subagent delegation is not wired in this runtime.' };
      }
      const res = await options.onDelegate({
        parentSessionId: ctx.sessionId,
        title: input.title,
        prompt: input.prompt,
        ...(input.driverId ? { driverId: input.driverId } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      return {
        ok: true,
        output: `Spawned child session ${res.sessionId} (${res.status})${res.summary ? `: ${redactLocalText(res.summary)}` : ''}`,
        summary: res.sessionId,
      };
    },
  };

  return [
    readTool as CoreToolDefinition,
    writeTool as CoreToolDefinition,
    editTool as CoreToolDefinition,
    multiEditTool as CoreToolDefinition,
    undoEditTool as CoreToolDefinition,
    execTool as CoreToolDefinition,
    globTool as CoreToolDefinition,
    grepTool as CoreToolDefinition,
    fetchTool as CoreToolDefinition,
    webSearchTool as CoreToolDefinition,
    repoMapTool as CoreToolDefinition,
    todoTool as CoreToolDefinition,
    artifactsTool as CoreToolDefinition,
    bgExecTool as CoreToolDefinition,
    delegateTool as CoreToolDefinition,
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

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  /** Adapt an opt-in module's `ctx.registerTool(...)` into a first-class CoreToolDefinition. */
  registerModuleTool(reg: ModuleToolRegistration): void {
    this.register({
      name: reg.name,
      riskClass: reg.riskClass,
      description: reg.description,
      inputSchema: reg.inputSchema,
      describeActivity: (input) => ({
        label: reg.activityLabel ? redactLocalText(reg.activityLabel(input)) : `Running ${reg.name}`,
      }),
      execute: async (input, ctx) => {
        const res = await reg.execute(input, {
          cwd: ctx.workspaceRoot,
          workspaceRoot: ctx.workspaceRoot,
          sessionId: ctx.sessionId,
        });
        return {
          ok: !res.isError,
          output: redactLocalText(res.output),
          ...(res.detail ? { summary: redactLocalText(res.detail) } : {}),
          ...(res.isError ? { error: redactLocalText(res.output) || `${reg.name} failed` } : {}),
        };
      },
    });
  }

  get(name: string): CoreToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): CoreToolDefinition[] {
    return [...this.tools.values()];
  }
}

export function getToolJsonSchema(tool: CoreToolDefinition): JsonSchemaObject {
  return tool.rawJsonSchema ?? zodToJsonSchema(tool.inputSchema);
}
