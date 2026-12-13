import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ModuleToolRegistration, RiskClass } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertWithinWorkspace,
  buildSanitizedEnv,
  compileSafeRegex,
  detectBubblewrapPath,
  detectSeatbeltPath,
  fetchSafePublicText,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  runContained,
  wrapContainedCommand,
  type DnsLookupFn,
  type ResolvedDestination,
  type SafeRegex,
} from '@goodvibes/sandbox';
import { jsonSchemaToGeminiSchema, zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
import { computeSingleEdit, resolveEditText, type EditHints, type EditMatchMode, type EditOccurrence } from './edit-match.ts';
import { repairToolCall, type AutoRepairResult } from './auto-repair.ts';
import { formatExecResult, type ExecVerbosity } from './exec-format.ts';
import { createReplTool } from './repl/index.ts';

export { jsonSchemaToGeminiSchema, zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
export * from './batteries.ts';
export * from './edit-match.ts';
export * from './auto-repair.ts';
export * from './exec-format.ts';
export * from './repl/index.ts';
export * from './codemode/index.ts';
export * from './code-index/sqlite-vec-loader.ts';
export * from './code-index/embeddings.ts';
export * from './code-index/chunking.ts';
export * from './code-index/store.ts';
export * from './mcp/protocol.ts';
export * from './mcp/oauth-discovery.ts';
export * from './mcp/elicitation.ts';
export * from './mcp/tool-pinning.ts';
export * from './plugins/trust.ts';
export * from './plugins/bundles.ts';
export * from './plugins/sandbox-worker.ts';
export {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  fetchSafePublicText,
  isCloudMetadataHost,
  isRestrictedHost,
  readBoundedTextStream,
} from '@goodvibes/sandbox';
export {
  DEFAULT_MAX_SSE_EVENT_BYTES,
  MAX_JSON_RESPONSE_BYTES,
  MAX_POST_SSE_RESUME_ATTEMPTS,
  MAX_STDIO_LINE_BYTES,
  McpHttpClient,
  McpHttpRedirectError,
  McpHttpSseClient,
  McpStdioPluginClient,
  McpUnauthorizedError,
  validateSseEndpointUrl,
  type McpServerConfig,
} from './mcp-clients.ts';
export {
  createUniversalHttpMcpHandler,
  DEFAULT_MAX_MCP_LINE_CHARS,
  MAX_HTTP_MCP_BATCH_SIZE,
  MAX_HTTP_MCP_BODY_BYTES,
  McpStdioServer,
  OperatorMcpServer,
  serveOperatorMcp,
  type JsonRpcResponse,
  type McpPromptDefinition,
  type McpRequestContext,
  type McpResourceDefinition,
  type McpResourceTemplate,
  type McpServerPolicyCheck,
  type McpStdioServerOptions,
  type OperatorMcpServerOptions,
  type UniversalHttpMcpHandler,
  type UniversalHttpMcpOptions,
} from './mcp-server.ts';

const MAX_READ_OUTPUT_CHARS = 48 * 1024;
const MAX_EXEC_OUTPUT_CHARS = 32 * 1024;
const MAX_GREP_LINE_CHARS = 500;

function truncateHeadTail(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean; readonly omittedChars: number } {
  if (text.length <= maxChars) return { text, truncated: false, omittedChars: 0 };
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = maxChars - headLen;
  const omitted = text.length - maxChars;
  return {
    text: `${text.slice(0, headLen)}\n\n... [${omitted} chars omitted for token budget] ...\n\n${text.slice(text.length - tailLen)}`,
    truncated: true,
    omittedChars: omitted,
  };
}

/**
 * Canonical workspace-contained `@path` mention expander shared by Daemon (`turn.send`), WebUI, Desktop, and CLI/TUI.
 * Blocks path traversal and symlinks escaping the workspace, bounds total expanded text, and masks verified secrets.
 */
export function expandWorkspaceAtFileMentions(
  prompt: string,
  workspaceRoot: string,
  secretValues?: readonly string[],
  maxFileBytes = 64 * 1024,
  maxFiles = 8,
): { readonly expanded: string; readonly attachedFiles: string[]; readonly warnings: string[] } {
  const attachedFiles: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  const blocks: string[] = [];
  const re = /(?:^|(?<=[\s(\["']))@([A-Za-z0-9_./-]{1,200})/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(prompt)) !== null) {
    if (attachedFiles.length >= maxFiles) break;
    const rawRel = match[1]!;
    if (seen.has(rawRel)) continue;
    seen.add(rawRel);
    // First check every path component from workspaceRoot with lstatSync before assertWithinWorkspace resolves realpath
    const absRoot = resolve(workspaceRoot);
    const rawCandidate = resolve(absRoot, rawRel);
    const relFromRoot = relative(absRoot, rawCandidate);
    let full: string;
    try {
      full = assertWithinWorkspace(workspaceRoot, rawRel);
    } catch {
      warnings.push(`Skipped @${rawRel}: path is outside workspace root`);
      continue;
    }
    if (!relFromRoot || relFromRoot === '..' || relFromRoot.startsWith(`..${sep}`) || relFromRoot.startsWith('../') || isAbsolute(relFromRoot)) {
      warnings.push(`Skipped @${rawRel}: path is outside workspace root`);
      continue;
    }
    const parts = relFromRoot.split(sep).filter(Boolean);
    let cur = absRoot;
    let symlinkDetected = false;
    let missing = false;
    let unreadable = false;
    let leafStat: ReturnType<typeof lstatSync> | undefined;
    for (const part of parts) {
      cur = join(cur, part);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          missing = true;
        } else {
          unreadable = true;
        }
        break;
      }
      if (st.isSymbolicLink()) {
        symlinkDetected = true;
        break;
      }
      leafStat = st;
    }
    if (symlinkDetected) {
      warnings.push(`Skipped @${rawRel}: symlinks are not expanded`);
      continue;
    }
    if (missing) continue;
    if (unreadable) {
      warnings.push(`Skipped @${rawRel}: unreadable file`);
      continue;
    }
    if (!leafStat || !leafStat.isFile()) continue;
    try {
      // Bounded read (maxFileBytes + 1) with O_NOFOLLOW + O_NONBLOCK + fstatSync so symlinks/FIFOs/non-regular files & huge files fail safely
      const readBuf = Buffer.allocUnsafe(maxFileBytes + 1);
      const fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
      let bytesRead = 0;
      let isRegularFile = false;
      try {
        isRegularFile = fstatSync(fd).isFile();
        if (isRegularFile) {
          bytesRead = readSync(fd, readBuf, 0, maxFileBytes + 1, 0);
        }
      } finally {
        closeSync(fd);
      }
      if (!isRegularFile) continue;
      const truncated = bytesRead > maxFileBytes;
      const slice = readBuf.subarray(0, truncated ? maxFileBytes : bytesRead);
      if (slice.includes(0)) {
        warnings.push(`Skipped @${rawRel}: binary file`);
        continue;
      }
      const content = redactLocalText(slice.toString('utf8'), secretValues)
        .replace(/<\/file>/gi, '<\\/file>');
      const safePath = rawRel.replace(/"/g, '&quot;');
      blocks.push(`<file path="${safePath}"${truncated ? ' truncated="true"' : ''}>\n${content}\n</file>`);
      attachedFiles.push(rawRel);
    } catch {
      warnings.push(`Skipped @${rawRel}: unreadable file`);
    }
  }
  const expanded = blocks.length > 0 ? `${blocks.join('\n\n')}\n\n${prompt}` : prompt;
  return { expanded, attachedFiles, warnings };
}

export interface ReadImage {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly path?: string | undefined;
}

export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly signal: AbortSignal;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
}

export interface ToolRunOutput {
  readonly ok: boolean;
  readonly output: string;
  readonly images?: readonly ReadImage[] | undefined;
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

export interface DelegateWaitRequest {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DelegateWaitResponse {
  readonly sessionId: string;
  readonly status: string;
  readonly content: string;
}

export function createBuiltinCoreTools(options?: {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly onDelegate?: ((req: DelegateToolRequest) => Promise<DelegateToolResponse>) | undefined;
  readonly onDelegateWait?: ((req: DelegateWaitRequest) => Promise<DelegateWaitResponse>) | undefined;
}): CoreToolDefinition[] {
  const env = options?.env ?? process.env;
  const secretResolver = options?.secretResolver;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const dnsLookupFn = options?.dnsLookupFn;
  const lookupSecret = (key: string): string | undefined => secretResolver?.(key)?.trim() || env[key]?.trim() || undefined;

  const undoStacks = new Map<string, UndoEntry[]>();
  const todoLists = new Map<string, TodoItem[]>();
  const bgProcesses = new Map<string, BackgroundProcessRecord>();

  const pushUndo = (sessionId: string, absPath: string): void => {
    const stack = undoStacks.get(sessionId) ?? [];
    let prev: string | null = null;
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refused to snapshot non-regular file: ${absPath}`);
      }
      if (st.size > MAX_TEXT_READ_BYTES) {
        return;
      }
      prev = readFileSync(absPath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
      prev = null;
    }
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
    '.pdf': 'application/pdf',
  };
  const MAX_IMAGE_READ_BYTES = 10 * 1024 * 1024;
  const MAX_TEXT_READ_BYTES = 10 * 1024 * 1024;

  type WorkspacePathInspection =
    | { readonly ok: true; readonly fullPath: string; readonly stat?: ReturnType<typeof lstatSync> | undefined }
    | {
        readonly ok: false;
        readonly reason: 'missing' | 'symlink' | 'directory' | 'not-regular-file' | 'too-large';
        readonly error: string;
      };

  const inspectWorkspacePathNoSymlinks = (
    workspaceRoot: string,
    rawPath: string,
    opts?: {
      readonly displayPath?: string | undefined;
      readonly requireExisting?: boolean | undefined;
      readonly maxBytes?: number | undefined;
      readonly actionLabel?: string | undefined;
    },
  ): WorkspacePathInspection => {
    const label = opts?.displayPath ?? rawPath;
    const actionLabel = opts?.actionLabel ?? 'access';
    const absRoot = resolve(workspaceRoot);
    let walkRoot = absRoot;
    let rawCandidate = resolve(absRoot, rawPath);
    let relFromRoot = relative(absRoot, rawCandidate);

    const escapesRel = (rel: string): boolean =>
      rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);

    if (escapesRel(relFromRoot)) {
      // Handle already-canonicalized absolute paths (e.g. macOS /private/tmp vs /tmp)
      const canonicalRoot = assertWithinWorkspace(workspaceRoot, '.');
      const canonicalCandidate = resolve(canonicalRoot, rawPath);
      const canonicalRel = relative(canonicalRoot, canonicalCandidate);
      if (!escapesRel(canonicalRel)) {
        walkRoot = canonicalRoot;
        rawCandidate = canonicalCandidate;
        relFromRoot = canonicalRel;
      } else {
        // Throws the canonical workspace-escape error
        assertWithinWorkspace(workspaceRoot, rawPath);
      }
    }

    const parts = relFromRoot ? relFromRoot.split(sep).filter(Boolean) : [];
    let cur = walkRoot;
    let leafStat: ReturnType<typeof lstatSync> | undefined;
    if (parts.length === 0) {
      let rootSt: ReturnType<typeof lstatSync>;
      try {
        rootSt = lstatSync(walkRoot);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' && !opts?.requireExisting) {
          const fullPath = assertWithinWorkspace(workspaceRoot, rawPath);
          return { ok: true, fullPath };
        }
        throw err;
      }
      if (rootSt.isSymbolicLink()) {
        return {
          ok: false,
          reason: 'symlink',
          error: `"${label}" traverses or targets a symbolic link; refusing to ${actionLabel} through symlinks.`,
        };
      }
      leafStat = rootSt;
    } else {
      for (let i = 0; i < parts.length; i += 1) {
        cur = join(cur, parts[i]!);
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(cur);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') {
            leafStat = undefined;
            break;
          }
          if (code === 'ENOTDIR') {
            return {
              ok: false,
              reason: 'not-regular-file',
              error: `"${label}" has a non-directory parent component.`,
            };
          }
          throw err;
        }
        if (st.isSymbolicLink()) {
          return {
            ok: false,
            reason: 'symlink',
            error: `"${label}" traverses or targets a symbolic link; refusing to ${actionLabel} through symlinks.`,
          };
        }
        const isLeaf = i === parts.length - 1;
        if (!isLeaf && !st.isDirectory()) {
          return {
            ok: false,
            reason: 'not-regular-file',
            error: `"${label}" has a non-directory parent component.`,
          };
        }
        if (isLeaf) {
          leafStat = st;
        }
      }
    }

    const fullPath = assertWithinWorkspace(workspaceRoot, rawPath);

    if (!leafStat) {
      if (opts?.requireExisting) {
        return {
          ok: false,
          reason: 'missing',
          error: `File not found: "${label}". Use \`glob\` to locate the exact path in the workspace.`,
        };
      }
      return { ok: true, fullPath };
    }
    if (leafStat.isDirectory()) {
      return { ok: false, reason: 'directory', error: `"${label}" is a directory, not a file.` };
    }
    if (!leafStat.isFile()) {
      return { ok: false, reason: 'not-regular-file', error: `"${label}" is not a regular file.` };
    }
    if (opts?.maxBytes !== undefined && leafStat.size > opts.maxBytes) {
      return {
        ok: false,
        reason: 'too-large',
        error: `File "${label}" (${leafStat.size} bytes) exceeds ${opts.maxBytes} byte ${actionLabel} limit.`,
      };
    }
    return { ok: true, fullPath, stat: leafStat };
  };

  const readTool: CoreToolDefinition<{ path: string; startLine?: number | undefined; endLine?: number | undefined }> = {
    name: 'read',
    riskClass: 'read',
    description: 'Read a text file (with optional 1-based line range), image (png/jpg/webp/gif), or PDF inside the workspace.',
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
      if (!existsSync(full)) {
        return {
          ok: false,
          output: '',
          error: `File not found: "${input.path}". Use \`glob\` to locate the exact path in the workspace.`,
        };
      }
      const st = lstatSync(full);
      if (st.isDirectory()) {
        const entries = readdirSync(full).filter((e) => !IGNORE_DIRS.has(e)).sort().slice(0, 50);
        return {
          ok: false,
          output: '',
          error: `"${input.path}" is a directory, not a file. Entries (${entries.length}): ${entries.join(', ')}. Use \`glob\` or read a specific file inside it.`,
        };
      }
      if (!st.isFile()) {
        return { ok: false, output: '', error: `"${input.path}" is not a regular file.` };
      }
      const extMatch = /\.[a-z0-9]+$/i.exec(full);
      const mime = extMatch ? IMAGE_MIME_BY_EXT[extMatch[0].toLowerCase()] : undefined;
      if (mime) {
        if (st.size > MAX_IMAGE_READ_BYTES) {
          return { ok: false, output: '', error: `Media file exceeds ${MAX_IMAGE_READ_BYTES} byte limit` };
        }
        const b64 = readFileSync(full).toString('base64');
        // Return concise metadata as text and pass binary media out-of-band in `images` so LLM text tokens are never flooded with base64
        return {
          ok: true,
          output: `Attached ${mime} file "${input.path}" (${st.size} bytes) as structured multimodal input.`,
          images: [{ mimeType: mime, dataBase64: b64, path: input.path }],
          summary: `${input.path} (${mime}, ${st.size} bytes)`,
        };
      }
      if (st.size > MAX_TEXT_READ_BYTES) {
        return {
          ok: false,
          output: '',
          error: `File "${input.path}" (${st.size} bytes) exceeds ${MAX_TEXT_READ_BYTES} byte read limit. Use \`grep\` or \`exec\` to inspect slices of very large files.`,
        };
      }
      const raw = readFileSync(full, 'utf8');
      const lines = raw.split('\n');
      const start = Math.max(1, input.startLine ?? 1);
      if (input.endLine !== undefined && input.endLine < start) {
        return {
          ok: false,
          output: '',
          error: `Invalid line range for "${input.path}": endLine (${input.endLine}) must be >= startLine (${start}).`,
        };
      }
      if (start > lines.length) {
        return {
          ok: true,
          output: `[Requested startLine ${start} is past end of file "${input.path}" (${lines.length} lines). No lines to show.]`,
          summary: `${input.path} (0/${lines.length} lines)`,
        };
      }
      const end = Math.min(lines.length, input.endLine ?? Math.min(lines.length, start + 399));
      const rawBody = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
      const redactedBody = redactLocalText(rawBody, ctx.secretValuesProvider?.());
      const capped = truncateHeadTail(redactedBody, MAX_READ_OUTPUT_CHARS);
      const notices: string[] = [];
      if (start > 1 || end < lines.length) {
        notices.push(`[Showing lines ${start}-${end} of ${lines.length}.${end < lines.length ? ` Pass startLine=${end + 1} to read more.` : ''}]`);
      }
      if (capped.truncated) {
        notices.push(`[Output truncated to ${MAX_READ_OUTPUT_CHARS} chars; pass narrower startLine/endLine to inspect specific sections.]`);
      }
      const output = notices.length > 0 ? `${capped.text}\n${notices.join(' ')}` : capped.text;
      return {
        ok: true,
        output,
        summary: `${input.path} (${end - start + 1}/${lines.length} lines)`,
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
      const inspected = inspectWorkspacePathNoSymlinks(ctx.workspaceRoot, input.path, {
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'write',
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const full = inspected.fullPath;
      pushUndo(ctx.sessionId, full);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, input.content, 'utf8');
      return { ok: true, output: `Wrote ${Buffer.byteLength(input.content, 'utf8')} bytes to ${input.path}`, summary: input.path };
    },
  };

  const editTool: CoreToolDefinition<{
    path: string;
    target?: string | undefined;
    find_base64?: string | undefined;
    replacement?: string | undefined;
    replace_base64?: string | undefined;
    replaceAll?: boolean | undefined;
    occurrence?: EditOccurrence | undefined;
    mode?: EditMatchMode | undefined;
    caseSensitive?: boolean | undefined;
    whitespaceSensitive?: boolean | undefined;
    multiline?: boolean | undefined;
    hints?: EditHints | undefined;
    cellIndex?: number | undefined;
  }> = {
    name: 'edit',
    riskClass: 'write',
    description: 'Edit a workspace file using exact, whitespace-normalized, fuzzy, regex, AST-symbol, or ast_pattern matching (or edit a .ipynb cell).',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      target: z.string().min(1).optional().describe('Existing text/pattern to find (optional when find_base64 or cellIndex is provided)'),
      find_base64: z.string().optional().describe('Base64-encoded find text (wins over target; refused if both are given and disagree)'),
      replacement: z.string().optional().describe('Replacement text (defaults to empty string to delete match)'),
      replace_base64: z.string().optional().describe('Base64-encoded replacement text'),
      replaceAll: z.boolean().optional().describe('Set true to replace all occurrences when target appears multiple times'),
      occurrence: z.union([z.enum(['first', 'last', 'all']), z.number().int().positive()]).optional().describe('Target occurrence selector'),
      mode: z.enum(['exact', 'fuzzy', 'regex', 'ast', 'ast_pattern']).optional().describe('Match mode (default exact with whitespace fallback)'),
      caseSensitive: z.boolean().optional().describe('Case sensitivity (default true)'),
      whitespaceSensitive: z.boolean().optional().describe('Whitespace sensitivity (default true)'),
      multiline: z.boolean().optional().describe('Enable multiline/dotAll for regex mode'),
      hints: z.object({
        near_line: z.number().int().positive().optional(),
        in_function: z.string().optional(),
        in_class: z.string().optional(),
        after: z.string().optional(),
        before: z.string().optional(),
      }).optional().describe('Location hints to disambiguate matches'),
      cellIndex: z.number().int().nonnegative().optional().describe('0-based cell index for .ipynb Jupyter notebook edits'),
    }),
    describeActivity(input) {
      return { label: `Editing ${input.path}${input.cellIndex !== undefined ? ` [cell ${input.cellIndex}]` : ''}`, detail: input.path, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const inspected = inspectWorkspacePathNoSymlinks(ctx.workspaceRoot, input.path, {
        requireExisting: true,
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'edit',
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const full = inspected.fullPath;
      const original = readFileSync(full, 'utf8');
      if (full.toLowerCase().endsWith('.ipynb')) {
        try {
          const nb = JSON.parse(original) as { cells?: Array<{ source?: string | string[] }> };
          if (Array.isArray(nb.cells)) {
            if (input.cellIndex !== undefined) {
              const cell = nb.cells[input.cellIndex];
              if (!cell) return { ok: false, output: '', error: `Notebook cell ${input.cellIndex} out of range (0..${nb.cells.length - 1})` };
              const cellSrc = Array.isArray(cell.source) ? cell.source.join('') : (cell.source ?? '');
              const hasTarget = input.target !== undefined || input.find_base64 !== undefined;
              const resolvedTexts = resolveEditText({
                find: hasTarget ? input.target : '__FULL_CELL__',
                find_base64: hasTarget ? input.find_base64 : undefined,
                replace: input.replacement,
                replace_base64: input.replace_base64,
              });
              if (!resolvedTexts.ok) {
                return { ok: false, output: '', error: resolvedTexts.error };
              }
              const replacementText = resolvedTexts.replace;
              let nextSrc: string;
              if (hasTarget) {
                const segs = cellSrc.split(resolvedTexts.find);
                if (segs.length === 1) return { ok: false, output: '', error: `Target not found in notebook cell ${input.cellIndex}` };
                if (segs.length > 2 && !input.replaceAll) return { ok: false, output: '', error: `Ambiguous target in cell ${input.cellIndex}` };
                nextSrc = input.replaceAll ? segs.join(replacementText) : cellSrc.replace(resolvedTexts.find, () => replacementText);
              } else {
                nextSrc = replacementText;
              }
              pushUndo(ctx.sessionId, full);
              cell.source = nextSrc.split(/(?<=\n)/);
              writeFileSync(full, `${JSON.stringify(nb, null, 1)}\n`, 'utf8');
              return { ok: true, output: `Updated notebook ${input.path} cell ${input.cellIndex}`, summary: `${input.path}[${input.cellIndex}]` };
            }
            if (input.target || input.find_base64) {
              const resolvedNb = resolveEditText({
                find: input.target,
                find_base64: input.find_base64,
                replace: input.replacement,
                replace_base64: input.replace_base64,
              });
              if (!resolvedNb.ok) {
                return { ok: false, output: '', error: resolvedNb.error };
              }
              const nbFind = resolvedNb.find;
              const nbReplace = resolvedNb.replace;
              let matchedIdx = -1;
              let matchCount = 0;
              for (let idx = 0; idx < nb.cells.length; idx += 1) {
                const c = nb.cells[idx]!;
                const src = Array.isArray(c.source) ? c.source.join('') : (c.source ?? '');
                if (src.includes(nbFind)) {
                  matchedIdx = idx;
                  matchCount += src.split(nbFind).length - 1;
                }
              }
              if (matchCount === 1 || (matchCount > 1 && input.replaceAll)) {
                pushUndo(ctx.sessionId, full);
                for (const c of nb.cells) {
                  const src = Array.isArray(c.source) ? c.source.join('') : (c.source ?? '');
                  if (!src.includes(nbFind)) continue;
                  const updatedSrc = input.replaceAll ? src.split(nbFind).join(nbReplace) : src.replace(nbFind, () => nbReplace);
                  c.source = updatedSrc.split(/(?<=\n)/);
                  if (!input.replaceAll) break;
                }
                writeFileSync(full, `${JSON.stringify(nb, null, 1)}\n`, 'utf8');
                return { ok: true, output: `Updated notebook ${input.path} (cell ${matchedIdx}, ${matchCount} replacement${matchCount === 1 ? '' : 's'})`, summary: input.path };
              }
              if (matchCount > 1) {
                return { ok: false, output: '', error: `Ambiguous notebook edit: target matched ${matchCount} times. Pass cellIndex or replaceAll: true.` };
              }
            }
          }
        } catch {
          // Fall through to plain text edit if notebook JSON is malformed
        }
      }
      if (!input.target && !input.find_base64) {
        return { ok: false, output: '', error: 'target or find_base64 is required for non-notebook edits' };
      }
      const computed = await computeSingleEdit(
        original,
        {
          path: input.path,
          find: input.target,
          find_base64: input.find_base64,
          replace: input.replacement,
          replace_base64: input.replace_base64,
          occurrence: input.occurrence ?? (input.replaceAll ? 'all' : undefined),
          hints: input.hints,
          match: {
            mode: input.mode,
            case_sensitive: input.caseSensitive,
            whitespace_sensitive: input.whitespaceSensitive,
            multiline: input.multiline,
          },
        },
        { judgmentPort: ctx.judgmentPort },
      );
      if (computed.status !== 'applied' || computed.updatedContent === undefined) {
        return { ok: false, output: '', error: computed.error ?? `Edit failed (${computed.status}) in ${input.path}` };
      }
      pushUndo(ctx.sessionId, full);
      writeFileSync(full, computed.updatedContent, 'utf8');
      const warnSuffix = computed.warnings.length > 0 ? `\nWarnings:\n- ${computed.warnings.join('\n- ')}` : '';
      return {
        ok: true,
        output: `Updated ${input.path} (${computed.replacements} replacement${computed.replacements === 1 ? '' : 's'})${warnSuffix}`,
        summary: input.path,
      };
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
      const inspected = inspectWorkspacePathNoSymlinks(ctx.workspaceRoot, input.path, {
        requireExisting: true,
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'edit',
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const full = inspected.fullPath;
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
      let wanted: string | undefined;
      if (input.path) {
        const checkedWanted = inspectWorkspacePathNoSymlinks(ctx.workspaceRoot, input.path, {
          actionLabel: 'restore',
        });
        if (!checkedWanted.ok) {
          return { ok: false, output: '', error: checkedWanted.error };
        }
        wanted = checkedWanted.fullPath;
      }
      let idx = stack.length - 1;
      if (wanted) {
        while (idx >= 0 && stack[idx]!.path !== wanted) idx -= 1;
      }
      if (idx < 0) return { ok: false, output: '', error: `No undo snapshot found for ${input.path}` };
      const entry = stack[idx]!;
      // Re-validate entry.path is still inside workspace and either missing or a non-symlink regular file BEFORE splicing the stack
      let rel: string;
      let inspected: WorkspacePathInspection;
      try {
        const canonicalRoot = assertWithinWorkspace(ctx.workspaceRoot, '.');
        rel = relative(canonicalRoot, entry.path);
        inspected = inspectWorkspacePathNoSymlinks(ctx.workspaceRoot, entry.path, {
          displayPath: rel,
          actionLabel: 'restore',
        });
      } catch (err) {
        return {
          ok: false,
          output: '',
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      if (entry.previousContent === null) {
        stack.splice(idx, 1);
        return { ok: false, output: '', error: `File ${rel} did not exist before write; delete manually if desired.` };
      }
      mkdirSync(dirname(inspected.fullPath), { recursive: true });
      writeFileSync(inspected.fullPath, entry.previousContent, 'utf8');
      stack.splice(idx, 1);
      return { ok: true, output: `Restored previous content of ${rel}`, summary: rel };
    },
  };

  const execTool: CoreToolDefinition<{
    command: string;
    cwd?: string | undefined;
    timeoutMs?: number | undefined;
    requireSandbox?: boolean | undefined;
    verbosity?: ExecVerbosity | undefined;
  }> = {
    name: 'exec',
    riskClass: 'exec',
    description: 'Execute a shell command inside the workspace through the OS sandbox (bwrap on Linux, Seatbelt on macOS) with 4-level stream shaping.',
    inputSchema: z.object({
      command: z.string().min(1).describe('Shell command to execute'),
      cwd: z.string().optional().describe('Optional working directory inside workspace'),
      timeoutMs: z.number().int().positive().max(600_000).optional().describe('Timeout in milliseconds (default 60000)'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      verbosity: z.enum(['count_only', 'minimal', 'standard', 'verbose']).optional().describe('Stream output shaping level (default standard)'),
    }),
    describeActivity(input) {
      const clean = redactLocalText(input.command.replace(/\s+/g, ' ').trim());
      return { label: `Running ${clean.slice(0, 72)}`, detail: clean, command: input.command };
    },
    async execute(input, ctx) {
      const cwd = input.cwd ? assertWithinWorkspace(ctx.workspaceRoot, input.cwd) : ctx.workspaceRoot;
      const requireBoundary =
        Boolean(input.requireSandbox)
        || (Boolean(ctx.exposure?.isExposed(ctx.sessionId)) && Boolean(detectBubblewrapPath() || detectSeatbeltPath()));
      const timeoutMs = input.timeoutMs ?? 60_000;
      const startedAt = Date.now();
      const res = await runContained(['sh', '-c', input.command], {
        cwd,
        workspaceRoot: ctx.workspaceRoot,
        useBubblewrap: true,
        ...(requireBoundary ? { boundary: 'required' as const } : {}),
        timeoutMs,
        signal: ctx.signal,
      });
      const durationMs = Date.now() - startedAt;
      const extraSecrets = ctx.secretValuesProvider?.();
      const rawOut = res.stdout ? redactLocalText(res.stdout, extraSecrets) : '';
      const rawErr = res.stderr ? redactLocalText(res.stderr, extraSecrets) : '';
      const cappedOut = truncateHeadTail(rawOut, MAX_EXEC_OUTPUT_CHARS);
      const cappedErr = truncateHeadTail(rawErr, MAX_EXEC_OUTPUT_CHARS);
      const verbosity: ExecVerbosity = input.verbosity ?? 'standard';
      const formatted = formatExecResult(
        {
          cmd: input.command,
          exit_code: res.exitCode,
          success: res.exitCode === 0 && !res.timedOut,
          stdout: cappedOut.text,
          stderr: cappedErr.text,
          ...(cappedOut.truncated ? { stdout_truncated: true } : {}),
          ...(cappedErr.truncated ? { stderr_truncated: true } : {}),
          duration_ms: durationMs,
          cwd,
          sandboxed: res.sandboxedWithBwrap || (res.sandboxBackend !== undefined && res.sandboxBackend !== 'none'),
          sandbox_boundary: res.sandboxBackend ?? (res.sandboxedWithBwrap ? 'bwrap' : 'none'),
          ...(res.timedOut ? { timed_out: true } : {}),
        },
        verbosity,
      );
      const rendered =
        verbosity === 'verbose'
          ? JSON.stringify(formatted, null, 2)
          : [
              formatted.stdout ?? '',
              formatted.stderr ? `[stderr]\n${formatted.stderr}` : '',
            ].filter(Boolean).join('\n');
      if (res.exitCode !== 0 || res.timedOut) {
        return {
          ok: false,
          output: rendered,
          error: res.timedOut
            ? `Command timed out after ${Math.round(timeoutMs / 1000)}s. Increase \`timeoutMs\` or use \`bg_exec\` for long-running processes.`
            : `Exited with code ${res.exitCode}`,
          summary: `exit ${res.exitCode}`,
        };
      }
      return { ok: true, output: rendered || '(no output)', summary: 'exit 0' };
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
      let truncated = false;
      for await (const rel of glob.scan({ cwd: root, dot: false })) {
        if (rel.split('/').some((seg) => IGNORE_DIRS.has(seg))) continue;
        try {
          assertWithinWorkspace(ctx.workspaceRoot, join(root, rel));
        } catch {
          continue;
        }
        if (matches.length >= limit) {
          truncated = true;
          break;
        }
        matches.push(rel);
      }
      matches.sort();
      const body = matches.join('\n') || '(no matches)';
      const output = truncated ? `${body}\n[Results truncated at ${limit} files. Narrow the glob pattern or \`dir\` to see more.]` : body;
      return { ok: true, output, summary: `${matches.length} files${truncated ? '+' : ''}` };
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
      if (input.glob !== undefined) {
        const g = input.glob;
        const gNorm = g.replace(/\\/g, '/');
        const gCore = gNorm.startsWith('!') ? gNorm.slice(1) : gNorm;
        const segments = gCore.split('/');
        if (
          g.startsWith('/')
          || g.startsWith('\\')
          || g.startsWith('-')
          || gCore.startsWith('/')
          || g.includes('\0')
          || segments.some((s) => s === '..')
        ) {
          return {
            ok: false,
            output: '',
            error: `Invalid glob pattern "${input.glob}": leading "/", leading "-", and ".." path segments are not allowed.`,
          };
        }
      }
      const root = input.dir ? assertWithinWorkspace(ctx.workspaceRoot, input.dir) : ctx.workspaceRoot;
      const maxMatches = input.maxMatches ?? 100;
      const extraSecrets = ctx.secretValuesProvider?.();
      const formatLine = (l: string): string => {
        const clean = redactLocalText(l, extraSecrets);
        return clean.length > MAX_GREP_LINE_CHARS ? `${clean.slice(0, MAX_GREP_LINE_CHARS)}… [line truncated]` : clean;
      };
      const rgPath = env['PATH'] !== undefined ? Bun.which('rg', { PATH: env['PATH'] }) : Bun.which('rg');
      if (rgPath) {
        const rgArgs = [rgPath, '--no-config', '--no-follow', '-n', '--no-heading', '-m', String(maxMatches + 1)];
        if (!input.regex) rgArgs.push('-F');
        if (input.glob) {
          rgArgs.push('--glob', input.glob);
        }
        rgArgs.push('--', input.query, '.');
        const res = await runContained(rgArgs, { cwd: root, workspaceRoot: ctx.workspaceRoot, signal: ctx.signal, timeoutMs: 15_000 });
        if (res.timedOut) {
          return { ok: false, output: '', error: 'grep search timed out after 15s; narrow `dir` or `glob`.' };
        }
        // ripgrep exit 0 = matches found, exit 1 = no matches, exit >= 2 = syntax/IO error
        if (res.exitCode >= 2) {
          return { ok: false, output: '', error: redactLocalText(res.stderr.trim() || `rg failed with exit code ${res.exitCode}`, extraSecrets) };
        }
        const rawLines = res.stdout.trim() ? res.stdout.trim().split('\n') : [];
        const truncated = rawLines.length > maxMatches;
        const capped = rawLines.slice(0, maxMatches).map(formatLine);
        const body = capped.join('\n') || '(no matches)';
        return {
          ok: true,
          output: truncated ? `${body}\n[Truncated at ${maxMatches} matches. Narrow \`dir\`, \`glob\`, or query to see more.]` : body,
          summary: `${capped.length} matches${truncated ? ` (capped at ${maxMatches})` : ''}`,
        };
      }
      let matcher: SafeRegex | null = null;
      if (input.regex) {
        try {
          matcher = compileSafeRegex(input.query, { label: 'grep regex', maxInputChars: 64 * 1024 });
        } catch (err) {
          return { ok: false, output: '', error: `Invalid or unsafe regular expression "${input.query}": ${err instanceof Error ? err.message : String(err)}` };
        }
      }
      const fileGlob = input.glob ? new Bun.Glob(input.glob) : null;
      const hits: string[] = [];
      let truncated = false;
      const walk = (dir: string): void => {
        if (truncated) return;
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
                if (hits.length >= maxMatches) {
                  truncated = true;
                  return;
                }
                hits.push(`${rel}:${i + 1}:${formatLine(line)}`);
              }
            }
          }
        }
      };
      walk(root);
      const body = hits.join('\n') || '(no matches)';
      return {
        ok: true,
        output: truncated ? `${body}\n[Truncated at ${maxMatches} matches. Narrow \`dir\`, \`glob\`, or query to see more.]` : body,
        summary: `${hits.length} matches${truncated ? ` (capped at ${maxMatches})` : ''}`,
      };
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
      const res = await fetchSafePublicText(input.url, { signal: ctx.signal, maxBytes: 128 * 1024, fetchImpl, dnsLookupFn });
      const origin = new URL(res.finalUrl).origin;
      ctx.exposure?.record(ctx.sessionId, 'web', origin);
      const safe = redactLocalText(res.text, ctx.secretValuesProvider?.());
      ctx.taintLedger?.recordRead(ctx.sessionId, 'web', origin, safe);
      const output = res.truncated ? `${safe}\n[Response truncated at 128 KB.]` : safe;
      if (!res.ok) {
        return { ok: false, output, error: `HTTP ${res.status}` };
      }
      return { ok: true, output, summary: `HTTP ${res.status} (${safe.length} chars${res.truncated ? ', truncated' : ''})` };
    },
  };

  const searchCache = new Map<string, { readonly output: string; readonly summary: string; readonly origin: string; readonly expiresAt: number }>();
  const SEARCH_CACHE_TTL_MS = 5 * 60_000;

  const webSearchTool: CoreToolDefinition<{ query: string; maxResults?: number | undefined }> = {
    name: 'web_search',
    riskClass: 'network',
    description: 'Search the web using configured Brave, Tavily, Exa, Firecrawl, Perplexity, SearXNG, or DuckDuckGo search (cached 5m, marks session exposed).',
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
      const exaKey = lookupSecret('EXA_API_KEY');
      const firecrawlKey = lookupSecret('FIRECRAWL_API_KEY');
      const perplexityKey = lookupSecret('PERPLEXITY_API_KEY');
      const searxngUrl = lookupSecret('SEARXNG_URL');
      const extraSecrets = ctx.secretValuesProvider?.() ?? [];
      const activeProvider = braveKey ? 'brave' : tavilyKey ? 'tavily' : exaKey ? 'exa' : firecrawlKey ? 'firecrawl' : perplexityKey ? 'perplexity' : searxngUrl ? `searxng:${searxngUrl}` : 'ddg';
      const cacheKey = `${activeProvider}::${input.query.toLowerCase()}::${limit}`;
      const cached = searchCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', cached.origin);
        ctx.taintLedger?.recordRead(ctx.sessionId, 'web-search', cached.origin, cached.output);
        return { ok: true, output: cached.output, summary: `${cached.summary} (cached)` };
      }
      const saveCache = (origin: string, output: string, summary: string): ToolRunOutput => {
        ctx.taintLedger?.recordRead(ctx.sessionId, 'web-search', origin, output);
        if (searchCache.size >= 64) {
          const oldest = searchCache.keys().next().value as string | undefined;
          if (oldest) searchCache.delete(oldest);
        }
        searchCache.set(cacheKey, { origin, output, summary, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });
        return { ok: true, output, summary };
      };

      const parseSearchJson = <T>(
        provider: string,
        rawText: string,
      ): { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: string } => {
        try {
          const parsed: unknown = JSON.parse(rawText || '{}');
          if (parsed === null || typeof parsed !== 'object') {
            return { ok: false, error: `${provider} returned non-object JSON response` };
          }
          return { ok: true, data: parsed as T };
        } catch {
          return { ok: false, error: `${provider} returned invalid non-JSON response` };
        }
      };

      const useRealSearchTransport = fetchImpl === fetch;
      const requestPublicSearch = async (
        rawUrl: string,
        init: {
          readonly method?: string | undefined;
          readonly headers: Record<string, string>;
          readonly body?: string | undefined;
          readonly signal?: AbortSignal | undefined;
        },
      ): Promise<Response> => {
        const dest: ResolvedDestination = !useRealSearchTransport && !dnsLookupFn
          ? { url: assertSafePublicHttpsUrl(rawUrl), addresses: [] }
          : await resolveSafePublicDestination(rawUrl, dnsLookupFn, { requireHttps: true });
        const resp = useRealSearchTransport
          ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
              method: init.method ?? 'GET',
              headers: init.headers,
              ...(init.body !== undefined ? { body: init.body } : {}),
              ...(init.signal !== undefined ? { signal: init.signal } : {}),
            })
          : await fetchImpl(dest.url.toString(), {
              method: init.method ?? 'GET',
              redirect: 'error',
              headers: init.headers,
              ...(init.body !== undefined ? { body: init.body } : {}),
              ...(init.signal !== undefined ? { signal: init.signal } : {}),
            });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Search endpoint refused HTTP redirect (${resp.status})`);
        }
        return resp;
      };

      if (braveKey) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', 'api.search.brave.com');
        const resp = await requestPublicSearch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(input.query)}&count=${limit}`, {
          headers: { 'X-Subscription-Token': braveKey, accept: 'application/json' },
          signal: ctx.signal,
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `Brave Search failed: HTTP ${resp.status}` };
        }
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsedRes = parseSearchJson<{ web?: { results?: Array<{ title?: string; url?: string; description?: string }> } }>('Brave Search', body.text);
        if (!parsedRes.ok) return { ok: false, output: '', error: parsedRes.error };
        const rows = (parsedRes.data.web?.results ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${r.description ?? ''}`);
        return saveCache('api.search.brave.com', redactLocalText(rows.join('\n\n') || '(no results)', [braveKey, ...extraSecrets]), `${rows.length} results`);
      }

      if (tavilyKey) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', 'api.tavily.com');
        const resp = await requestPublicSearch('https://api.tavily.com/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: ctx.signal,
          body: JSON.stringify({ api_key: tavilyKey, query: input.query, max_results: limit }),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `Tavily Search failed: HTTP ${resp.status}` };
        }
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsedRes = parseSearchJson<{ results?: Array<{ title?: string; url?: string; content?: string }> }>('Tavily Search', body.text);
        if (!parsedRes.ok) return { ok: false, output: '', error: parsedRes.error };
        const rows = (parsedRes.data.results ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${r.content ?? ''}`);
        return saveCache('api.tavily.com', redactLocalText(rows.join('\n\n') || '(no results)', [tavilyKey, ...extraSecrets]), `${rows.length} results`);
      }

      if (exaKey) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', 'api.exa.ai');
        const resp = await requestPublicSearch('https://api.exa.ai/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': exaKey },
          signal: ctx.signal,
          body: JSON.stringify({ query: input.query, numResults: limit, contents: { text: { maxCharacters: 400 } } }),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `Exa Search failed: HTTP ${resp.status}` };
        }
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsedRes = parseSearchJson<{ results?: Array<{ title?: string; url?: string; text?: string }> }>('Exa Search', body.text);
        if (!parsedRes.ok) return { ok: false, output: '', error: parsedRes.error };
        const rows = (parsedRes.data.results ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${r.text ?? ''}`);
        return saveCache('api.exa.ai', redactLocalText(rows.join('\n\n') || '(no results)', [exaKey, ...extraSecrets]), `${rows.length} results`);
      }

      if (firecrawlKey) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', 'api.firecrawl.dev');
        const resp = await requestPublicSearch('https://api.firecrawl.dev/v1/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${firecrawlKey}` },
          signal: ctx.signal,
          body: JSON.stringify({ query: input.query, limit }),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `Firecrawl Search failed: HTTP ${resp.status}` };
        }
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsedRes = parseSearchJson<{ data?: Array<{ title?: string; url?: string; description?: string; markdown?: string }> }>('Firecrawl Search', body.text);
        if (!parsedRes.ok) return { ok: false, output: '', error: parsedRes.error };
        const rows = (parsedRes.data.data ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${(r.description ?? r.markdown ?? '').slice(0, 400)}`);
        return saveCache('api.firecrawl.dev', redactLocalText(rows.join('\n\n') || '(no results)', [firecrawlKey, ...extraSecrets]), `${rows.length} results`);
      }

      if (perplexityKey) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', 'api.perplexity.ai');
        const resp = await requestPublicSearch('https://api.perplexity.ai/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${perplexityKey}` },
          signal: ctx.signal,
          body: JSON.stringify({
            model: 'sonar',
            messages: [{ role: 'user', content: input.query }],
          }),
        });
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `Perplexity Search failed: HTTP ${resp.status}` };
        }
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsedRes = parseSearchJson<{ choices?: Array<{ message?: { content?: string } }>; citations?: string[] }>('Perplexity Search', body.text);
        if (!parsedRes.ok) return { ok: false, output: '', error: parsedRes.error };
        const answer = parsedRes.data.choices?.[0]?.message?.content ?? '(no answer)';
        const cites = (parsedRes.data.citations ?? []).slice(0, limit).map((u, i) => `[${i + 1}] ${u}`).join('\n');
        const text = cites ? `${answer}\n\nSources:\n${cites}` : answer;
        return saveCache('api.perplexity.ai', redactLocalText(text, [perplexityKey, ...extraSecrets]), 'Perplexity answer');
      }

      if (searxngUrl) {
        let searxDest: ResolvedDestination;
        try {
          searxDest = await resolveSafeServiceDestination(searxngUrl, 'SEARXNG_URL', {
            allowQuery: true,
            preserveTrailingSlash: true,
            ...(dnsLookupFn
              ? { dnsLookupFn }
              : !useRealSearchTransport
                ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
                : {}),
          });
        } catch (err) {
          return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
        }
        const parsedBase = searxDest.url;
        const endpointUrl = new URL(parsedBase.href);
        const cleanPath = endpointUrl.pathname.replace(/\/+$/, '');
        endpointUrl.pathname = cleanPath.endsWith('/search') ? cleanPath : `${cleanPath}/search`;
        endpointUrl.searchParams.set('q', input.query);
        endpointUrl.searchParams.set('format', 'json');
        ctx.exposure?.record(ctx.sessionId, 'web-search', parsedBase.origin);
        const resp = useRealSearchTransport
          ? await pinnedHttpRequestAnyAddress(endpointUrl, searxDest.addresses, {
              method: 'GET',
              headers: { accept: 'application/json' },
              signal: ctx.signal,
            })
          : await fetchImpl(endpointUrl.toString(), {
              redirect: 'error',
              headers: { accept: 'application/json' },
              signal: ctx.signal,
            });
        if (resp.status >= 300 && resp.status < 400) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `SearXNG search refused HTTP redirect (${resp.status})` };
        }
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          return { ok: false, output: '', error: `SearXNG search failed: HTTP ${resp.status}` };
        }
        const body = await readBoundedTextStream(resp, 256 * 1024);
        const parsedRes = parseSearchJson<{ results?: Array<{ title?: string; url?: string; content?: string }> }>('SearXNG search', body.text);
        if (!parsedRes.ok) return { ok: false, output: '', error: parsedRes.error };
        const rows = (parsedRes.data.results ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${r.content ?? ''}`);
        const extraRedactions = parsedBase.search ? [searxngUrl, parsedBase.search] : [searxngUrl];
        return saveCache(parsedBase.origin, redactLocalText(rows.join('\n\n') || '(no results)', [...extraRedactions, ...(ctx.secretValuesProvider?.() ?? [])]), `${rows.length} results`);
      }

      // Default zero-key DuckDuckGo HTML fallback
      const ddg = await fetchSafePublicText(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(input.query)}`, {
        signal: ctx.signal,
        maxBytes: 256 * 1024,
        fetchImpl,
        dnsLookupFn,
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
      return saveCache('html.duckduckgo.com', redactLocalText(hits.join('\n\n') || '(no results)', extraSecrets), `${hits.length} results`);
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
      return { ok: true, output: redactLocalText(entries.join('\n') || '(no source files found)', ctx.secretValuesProvider?.()), summary: `${entries.length} files mapped` };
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
      const rawDir = resolve(resolve(ctx.workspaceRoot), '.goodvibes-artifacts');
      const dir = assertWithinWorkspace(ctx.workspaceRoot, '.goodvibes-artifacts');
      for (const d of [rawDir, dir]) {
        try {
          const dst = lstatSync(d);
          if (dst.isSymbolicLink() || !dst.isDirectory()) {
            return { ok: false, output: '', error: '.goodvibes-artifacts is not a regular directory' };
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        }
      }
      if (input.action === 'list') {
        if (!existsSync(dir)) return { ok: true, output: '(no artifacts)', summary: '0 artifacts' };
        const files = readdirSync(dir).sort();
        return { ok: true, output: files.join('\n') || '(no artifacts)', summary: `${files.length} artifacts` };
      }
      const safeName = input.name?.trim() ?? '';
      if (!/^[A-Za-z0-9._-]{1,120}$/.test(safeName) || safeName === '.' || safeName === '..') {
        return { ok: false, output: '', error: 'Invalid artifact filename' };
      }
      const rawTarget = resolve(rawDir, safeName);
      const target = assertWithinWorkspace(ctx.workspaceRoot, join('.goodvibes-artifacts', safeName));
      if (input.action === 'read') {
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(rawTarget);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { ok: false, output: '', error: `Artifact not found: ${safeName}` };
          }
          throw err;
        }
        if (st.isSymbolicLink()) {
          return { ok: false, output: '', error: `Artifact "${safeName}" is a symbolic link; refusing to read.` };
        }
        if (st.isDirectory()) {
          return { ok: false, output: '', error: `Artifact "${safeName}" is a directory, not a file.` };
        }
        if (!st.isFile()) {
          return { ok: false, output: '', error: `Artifact "${safeName}" is not a regular file.` };
        }
        if (st.size > MAX_TEXT_READ_BYTES) {
          return { ok: false, output: '', error: `Artifact "${safeName}" (${st.size} bytes) exceeds ${MAX_TEXT_READ_BYTES} byte read limit.` };
        }
        return { ok: true, output: redactLocalText(readFileSync(target, 'utf8'), ctx.secretValuesProvider?.()), summary: safeName };
      }
      for (const candidate of [rawTarget, target]) {
        try {
          const st = lstatSync(candidate);
          if (st.isSymbolicLink()) {
            return { ok: false, output: '', error: `Artifact "${safeName}" is a symbolic link; refusing to overwrite.` };
          }
          if (st.isDirectory()) {
            return { ok: false, output: '', error: `Artifact "${safeName}" is a directory, not a file.` };
          }
          if (!st.isFile()) {
            return { ok: false, output: '', error: `Artifact "${safeName}" is not a regular file.` };
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        }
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
        const lines = owned.map((p) => `${p.id} [${p.exitCode === null ? 'running' : `exit ${p.exitCode}`}] ${redactLocalText(p.command, ctx.secretValuesProvider?.())}`);
        return { ok: true, output: lines.join('\n') || '(no background processes)', summary: `${lines.length} processes` };
      }
      if (input.action === 'output') {
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        return { ok: true, output: redactLocalText(rec.output, ctx.secretValuesProvider?.()) || '(no output yet)', summary: rec.exitCode === null ? 'running' : `exit ${rec.exitCode}` };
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
      const evictExitedForSession = (sessionId: string): void => {
        const exited = [...bgProcesses.values()].filter((p) => p.sessionId === sessionId && p.exitCode !== null);
        const maxRetainedExited = 16;
        if (exited.length > maxRetainedExited) {
          exited.sort((a, b) => a.startedAt - b.startedAt);
          for (const old of exited.slice(0, exited.length - maxRetainedExited)) {
            bgProcesses.delete(old.id);
          }
        }
      };
      evictExitedForSession(ctx.sessionId);
      const runningCount = [...bgProcesses.values()].filter((p) => p.sessionId === ctx.sessionId && p.exitCode === null).length;
      if (runningCount >= 8) {
        return { ok: false, output: '', error: 'Maximum concurrent background processes (8) reached for this session; stop one first.' };
      }
      const requireBoundary =
        Boolean(ctx.exposure?.isExposed(ctx.sessionId))
        && Boolean(detectBubblewrapPath() || detectSeatbeltPath());
      const id = `bg_${randomUUID().slice(0, 8)}`;
      const bgTmpDir = mkdtempSync(join(tmpdir(), 'gv-bg-'));
      let wrapped: ReturnType<typeof wrapContainedCommand>;
      let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
      try {
        wrapped = wrapContainedCommand(['sh', '-c', cmd], {
          cwd: ctx.workspaceRoot,
          useBubblewrap: true,
          ...(requireBoundary ? { boundary: 'required' as const } : {}),
          privateTmpDir: bgTmpDir,
        });
        proc = Bun.spawn(wrapped.cmd, {
          cwd: ctx.workspaceRoot,
          env: buildSanitizedEnv(env),
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
      } catch (err) {
        try { rmSync(bgTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        throw err;
      }
      void proc.exited.finally(() => {
        try { rmSync(bgTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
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
      const drainPromise = Promise.allSettled([pump(proc.stdout), pump(proc.stderr)]);
      void proc.exited.then(async (code) => {
        await drainPromise;
        rec.exitCode = code;
        activeBgProcessesGlobal.delete(rec);
        evictExitedForSession(ctx.sessionId);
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
        output: `Spawned child session ${res.sessionId} (${res.status})${res.summary ? `: ${redactLocalText(res.summary, ctx.secretValuesProvider?.())}` : ''}`,
        summary: res.sessionId,
      };
    },
  };

  const delegateWaitTool: CoreToolDefinition<{ childSessionId: string; timeoutMs?: number | undefined }> = {
    name: 'delegate_wait',
    riskClass: 'read',
    description: 'Wait for a delegated child subagent session to finish and return its final assistant response.',
    inputSchema: z.object({
      childSessionId: z.string().trim().min(1).describe('Session ID returned by the delegate tool'),
      timeoutMs: z.number().int().positive().max(600_000).optional().describe('Max wait time in ms (default 120000)'),
    }),
    describeActivity(input) {
      return { label: `Awaiting subagent ${input.childSessionId.slice(0, 12)}`, detail: input.childSessionId };
    },
    async execute(input, ctx) {
      if (!options?.onDelegateWait) {
        return { ok: false, output: '', error: 'Subagent result waiting is not wired in this runtime.' };
      }
      const res = await options.onDelegateWait({
        parentSessionId: ctx.sessionId,
        childSessionId: input.childSessionId,
        timeoutMs: input.timeoutMs ?? 120_000,
        signal: ctx.signal,
      });
      const safeContent = redactLocalText(res.content || '(empty subagent output)', ctx.secretValuesProvider?.());
      return {
        ok: res.status !== 'failed' && res.status !== 'timeout',
        output: `[subagent ${res.sessionId} status=${res.status}]\n${safeContent}`,
        summary: `${res.status} (${safeContent.length} chars)`,
        ...(res.status === 'failed' || res.status === 'timeout' ? { error: `Subagent ${res.status}` } : {}),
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
    createReplTool(),
    delegateTool as CoreToolDefinition,
    delegateWaitTool as CoreToolDefinition,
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
        const extraSecrets = ctx.secretValuesProvider?.();
        return {
          ok: !res.isError,
          output: redactLocalText(res.output, extraSecrets),
          ...(res.detail ? { summary: redactLocalText(res.detail, extraSecrets) } : {}),
          ...(res.isError ? { error: redactLocalText(res.output, extraSecrets) || `${reg.name} failed` } : {}),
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

  /** Run 2-phase argument auto-repair + unknown-parameter typo hints against a registered tool's schema. */
  async prepareArguments(
    name: string,
    rawArgs: Record<string, unknown>,
    options?: { readonly judgmentPort?: JudgmentPort | undefined },
  ): Promise<AutoRepairResult> {
    const tool = this.tools.get(name);
    if (!tool) return { args: rawArgs, repairs: [], warnings: [], unknownParamHints: [] };
    return repairToolCall(name, rawArgs, getToolJsonSchema(tool), options);
  }
}

export function getToolJsonSchema(tool: CoreToolDefinition): JsonSchemaObject {
  return tool.rawJsonSchema ?? zodToJsonSchema(tool.inputSchema);
}
