import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ModuleToolRegistration, RiskClass, ToolOutput, ToolSecretUse } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { HiddenText, redactLocalText, TurnedDownTexts } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeWorkspaceDir,
  assertWithinAnyWorkspace,
  assertWithinWorkspace,
  buildSanitizedEnv,
  compileSafeRegex,
  ContainmentUnavailableError,
  fetchSafePublicText,
  hasOsContainmentBackend,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafePublicDestination,
  resolveSafeServiceDestination, resolveShellCommandArgv,
  runContained,
  wrapContainedCommand,
  writeFileAtomic,
  type DnsLookupFn,
  type ResolvedDestination,
  type SafeRegex,
} from '@goodvibes/sandbox';
import { zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
import { computeSingleEdit, resolveEditText, type EditHints, type EditMatchMode, type EditOccurrence } from './edit-match.ts';
import { repairToolCall, type AutoRepairResult } from './auto-repair.ts';
import { formatExecResult, type ExecVerbosity } from './exec-format.ts';
import { createReplTool, ReplHistoryStore } from './repl/index.ts';
import {
  isSensitiveWorkspaceFilePath,
  redactTextPreservingLines,
  SENSITIVE_RIPGREP_EXCLUDE_GLOBS,
  sliceUtf16SafeEnd,
  sliceUtf16SafeStart,
} from './sensitive-files.ts';
import {
  escapesWorkspaceRelative,
  inspectMultiWorkspacePathNoSymlinks,
  inspectWorkspacePathNoSymlinks,
  resolveContainedWorkspaceBinds,
  resolveMultiWorkspaceTarget,
  resolveWorkspaceRoots,
  type MultiWorkspaceContextLike,
  type WorkspacePathInspection,
} from './multi-workspace.ts';
import { diffOutput, diffText, unrefTimer } from '@goodvibes/contracts';
import { canOpenFolder, isNoAccessError, scanReadableFiles, unreadableInRipgrepMessages, unreadableNote } from './file-search.ts';
import { decodeFileText, encodeFileText, encodingName, readableFileText, shownFileText, type FileEncoding } from './file-text.ts';
import { contentAfter, isUnchangedSince, takeBackChange, undoEntry, type UndoEntry } from './undo-change.ts';

export {
  assertSafeWorkspaceRoots,
  expandWorkspaceAtFileMentions,
  inspectMultiWorkspacePathNoSymlinks,
  inspectWorkspacePathNoSymlinks,
  isPathInsideReadOnlyRoot,
  isWorkspaceRootReadOnly,
  resolveContainedWorkspaceBinds,
  resolveMultiWorkspaceTarget,
  resolveWorkspaceRoots,
  type ContainedWorkspaceBindOptions,
  type MultiWorkspaceContextLike,
  type ResolvedWorkspaceRoots,
  type WorkspacePathInspection,
} from './multi-workspace.ts';
export { isSensitiveWorkspaceFilePath, redactTextPreservingLines } from './sensitive-files.ts';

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
export * from './code-index/multi-root.ts';
import {
  assertNoUnconsumedSecretRefs,
  createRequestUserSecretTool,
  type OneUseSecretRefStore,
} from './secret-ref-store.ts';
import { COMMAND_TAKES_SECRETS, EDIT_TAKES_SECRETS, fillTypedSecrets, URL_TAKES_SECRETS } from './secret-fill.ts';
export * from './secret-ref-store.ts';
export * from './mcp/protocol.ts';
export * from './mcp/oauth-discovery.ts';
export * from './mcp/elicitation.ts';
export * from './mcp/tool-pinning.ts';
export * from './quickjs-module.ts';
export * from './plugins/trust.ts';
export * from './plugins/bundles.ts';
export * from './plugins/sandbox-worker.ts';
export * from './plugins/runtime-host.ts';
export {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  fetchSafePublicText,
  isCloudMetadataHost,
  isRestrictedHost,
  readBoundedTextStream,
} from '@goodvibes/sandbox';
export {
  buildMcpToolInfos,
  DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES,
  DEFAULT_MAX_MCP_RESOURCE_BYTES,
  DEFAULT_MAX_SSE_EVENT_BYTES,
  extractMcpToolUiResourceUri,
  isMcpInputSchemaDeclarable,
  MAX_JSON_RESPONSE_BYTES,
  MAX_MCP_RESOURCE_BYTES,
  MAX_POST_SSE_RESUME_ATTEMPTS,
  MAX_STDIO_LINE_BYTES,
  McpHttpClient,
  McpHttpRedirectError,
  McpHttpSseClient,
  McpStdioPluginClient,
  McpUnauthorizedError,
  parseMcpReadResourceResult,
  validateMcpResourceUri,
  validateSseEndpointUrl,
  type McpReadResourceOptions,
  type McpReadResourceResult,
  type McpResourceContentItem,
  type McpSchemaDeclarabilityResult,
  type McpServerConfig,
  type McpToolDescriptor,
  type McpToolExposure,
  type McpToolInfo,
  type RawMcpTool,
} from './mcp-clients.ts';
export {
  isWorkspaceIndependentMcpMethod, WORKSPACE_INDEPENDENT_MCP_METHODS,
  type HttpWorkspaceResolutionOutcome, type JsonRpcResponse,
  type McpHttpWorkspaceResolver, type McpHttpWorkspaceSessionState,
  type McpRequestContext, type McpServerPolicyCheck, type McpToolResultNotification,
  type McpWorkspaceResolution, type McpWorkspaceResolver,
} from './mcp-workspace-binding.ts';
export {
  createUniversalHttpMcpHandler, DEFAULT_MAX_MCP_LINE_CHARS, MAX_HTTP_MCP_BATCH_SIZE, MAX_HTTP_MCP_BODY_BYTES,
  McpStdioServer, OperatorMcpServer, serveOperatorMcp,
  type McpPromptDefinition, type McpResourceDefinition, type McpResourceTemplate,
  type McpStdioServerOptions, type OperatorMcpServerOptions,
  type UniversalHttpMcpHandler, type UniversalHttpMcpOptions,
} from './mcp-server.ts';

const MAX_READ_OUTPUT_CHARS = 48 * 1024;
const MAX_EXEC_OUTPUT_CHARS = 32 * 1024;
const MAX_GREP_LINE_CHARS = 500;
const WEB_SEARCH_TIMEOUT_MS = 20_000;

function truncateHeadTail(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean; readonly omittedChars: number } {
  if (text.length <= maxChars) return { text, truncated: false, omittedChars: 0 };
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = maxChars - headLen;
  const head = sliceUtf16SafeStart(text, headLen);
  const tail = sliceUtf16SafeEnd(text, tailLen);
  const omitted = Math.max(0, text.length - head.length - tail.length);
  return {
    text: `${head}\n\n... [${omitted} chars omitted for token budget] ...\n\n${tail}`,
    truncated: true,
    omittedChars: omitted,
  };
}

export interface ReadImage {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly path?: string | undefined;
}

export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** Optional attached workspace roots permitted for multi-repo sessions. */
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  /** Optional read-only workspace roots that may be read/searched but NEVER written. */
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  /** When true (e.g. plan mode or non-owner turn), all workspace roots including `cwd` are treated as read-only. */
  readonly isReadOnlySession?: boolean | undefined;
  readonly signal: AbortSignal;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  /** Require OS sandbox containment fail-closed (e.g. from ManagedPolicy `requireOsContainment`). */
  readonly requireOsContainment?: boolean | undefined;
  /** Network isolation directive propagated from PolicyDecision / session policy (`true` = disable network, `false` = explicitly permitted). */
  readonly isolateNetwork?: boolean | undefined;
  /** Optional OS containment backend availability probe override for deterministic unit tests. */
  readonly hasOsContainment?: (() => boolean) | undefined;
}

export interface ToolContainmentResolution {
  readonly requireBoundary: boolean;
  readonly isolateNetwork: boolean;
  readonly hasOsContainment: boolean;
  readonly blockedError?: string | undefined;
}

/**
 * Resolve fail-closed OS containment and network isolation requirements uniformly across
 * `exec`, `bg_exec`, and `repl`.
 */
export function resolveToolContainment(
  ctx: Pick<ToolExecutionContext, 'requireOsContainment' | 'isolateNetwork' | 'hasOsContainment'>,
  input?: {
    readonly requireSandbox?: boolean | undefined;
    readonly isolateNetwork?: boolean | undefined;
  },
): ToolContainmentResolution {
  const requireBoundary = Boolean(input?.requireSandbox) || Boolean(ctx.requireOsContainment);
  const isolateNetwork = ctx.isolateNetwork === true || input?.isolateNetwork === true;
  const hasOsContainment = ctx.hasOsContainment
    ? ctx.hasOsContainment()
    : hasOsContainmentBackend();
  const needsOsContainment = requireBoundary || isolateNetwork;
  if (needsOsContainment && !hasOsContainment) {
    const blockedError = isolateNetwork
      ? 'Refused to execute with isolateNetwork=true because no OS sandbox backend (bwrap, seatbelt, or Landlock) is available.'
      : 'Refused to execute because OS sandbox containment (bwrap, seatbelt, or Landlock) is required but unavailable on this host.';
    return { requireBoundary, isolateNetwork, hasOsContainment, blockedError };
  }
  return { requireBoundary, isolateNetwork, hasOsContainment };
}

export interface ToolRunOutput {
  readonly ok: boolean;
  readonly output: string;
  readonly images?: readonly ReadImage[] | undefined;
  readonly error?: string | undefined;
  readonly summary?: string | undefined;
  /** What people see when they open the call, when that isn't `output` itself: a file's text or the lines an edit changed. */
  readonly shown?: ToolOutput | undefined;
}

export type ToolExposure = 'direct' | 'codemode';

export interface CoreToolDefinition<TInput = unknown> {
  readonly name: string;
  readonly riskClass: RiskClass;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  /** Optional explicit JSON Schema (e.g. from MCP servers) overriding Zod conversion. */
  readonly rawJsonSchema?: JsonSchemaObject | undefined;
  /**
   * Exposure mode for provider tool declarations:
   * - `'direct'` (default): safe for direct LLM provider tool declarations and codemode.
   * - `'codemode'`: skip in direct provider tool declarations; invoke safely via QuickJS codemode.
   */
  readonly exposure?: ToolExposure | undefined;
  /** Optional explanation when `exposure === 'codemode'`. */
  readonly exposureReason?: string | undefined;
  /** Optional MCP Apps `_meta.ui.resourceUri` (`ui://...`) associated with this tool. */
  readonly uiResourceUri?: string | undefined;
  /** Set when the tool may be given a secret the person typed for the agent. */
  readonly takesSecrets?: ToolSecretUse | undefined;
  /** Human-readable activity label shown live in WebUI/Desktop/CLI (NEVER `[REDACTED]`). */
  describeActivity(input: TInput, context?: ToolActivityContext): { readonly label: string; readonly detail?: string | undefined; readonly command?: string | undefined; readonly targetPaths?: readonly string[] | undefined };
  execute(input: TInput, ctx: ToolExecutionContext): Promise<ToolRunOutput>;
}

export interface ToolActivityContext {
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
}

/** What changed in a file. Secrets are taken out of the whole texts: a hunk can show too little of one to tell it by. */
function shownChange(ctx: ToolExecutionContext, path: string, before: string, after: string): ToolOutput | undefined {
  const secrets = ctx.secretValuesProvider?.();
  return diffOutput([{ path, hunks: diffText(before, after, 1, (text) => redactTextPreservingLines(shownFileText(text), secrets)) }]);
}

/** A wide window has room for this much of a command beside what came of it. */
const MAX_LABEL_COMMAND_CHARS = 160;

const shortCommand = (command: string): string =>
  (command.length <= MAX_LABEL_COMMAND_CHARS ? command : `${command.slice(0, MAX_LABEL_COMMAND_CHARS - 1)}…`);

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'target', '.next', '.turbo', '.goodvibes']);
const MAX_UNDO_PER_SESSION = 50;
const MAX_UNDO_BYTES_PER_SESSION = 8 * 1024 * 1024;
const MAX_UNDO_BYTES_GLOBAL = 32 * 1024 * 1024;
export const MAX_CORE_TOOL_STATE_SESSIONS = 128;
export const MAX_RETAINED_EXITED_BG_PROCESSES_PER_SESSION = 16;
export const MAX_RETAINED_EXITED_BG_PROCESSES_GLOBAL = 64;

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
  readonly streamAbort: AbortController;
  readonly getSnapshotOutput: () => string;
  output: string;
  exitCode: number | null;
  stopping: boolean;
  killTimer?: ReturnType<typeof setTimeout> | undefined;
}

function touchLruMap<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Bounded per-session state container for daemon-singleton built-in core tools
 * (`undo_edit`, `todo`, `bg_exec`, and `repl`). Enforces cross-session LRU caps
 * and exposes `clearSession(sessionId)` for `session.deleted` cleanup.
 */
export class CoreToolSessionState {
  readonly undoStacks = new Map<string, UndoEntry[]>();
  readonly todoLists = new Map<string, TodoItem[]>();
  readonly bgProcesses = new Map<string, BackgroundProcessRecord>();
  readonly turnedDown = new TurnedDownTexts();
  readonly replHistory: ReplHistoryStore;
  readonly maxSessions: number;
  readonly maxExitedBgGlobal: number;

  constructor(options?: {
    readonly maxSessions?: number | undefined;
    readonly maxExitedBgGlobal?: number | undefined;
  }) {
    this.maxSessions = Math.max(1, Math.floor(options?.maxSessions ?? MAX_CORE_TOOL_STATE_SESSIONS));
    this.maxExitedBgGlobal = Math.max(1, Math.floor(options?.maxExitedBgGlobal ?? MAX_RETAINED_EXITED_BG_PROCESSES_GLOBAL));
    this.replHistory = new ReplHistoryStore(this.maxSessions);
  }

  evictExitedBgProcesses(sessionId?: string): void {
    if (sessionId !== undefined) {
      const sessionExited = [...this.bgProcesses.values()].filter((p) => p.sessionId === sessionId && p.exitCode !== null);
      if (sessionExited.length > MAX_RETAINED_EXITED_BG_PROCESSES_PER_SESSION) {
        sessionExited.sort((a, b) => a.startedAt - b.startedAt);
        for (const old of sessionExited.slice(0, sessionExited.length - MAX_RETAINED_EXITED_BG_PROCESSES_PER_SESSION)) {
          this.bgProcesses.delete(old.id);
        }
      }
    }
    const allExited = [...this.bgProcesses.values()].filter((p) => p.exitCode !== null);
    if (allExited.length > this.maxExitedBgGlobal) {
      allExited.sort((a, b) => a.startedAt - b.startedAt);
      for (const old of allExited.slice(0, allExited.length - this.maxExitedBgGlobal)) {
        this.bgProcesses.delete(old.id);
      }
    }
  }

  clearSession(sessionId: string): void {
    this.undoStacks.delete(sessionId);
    this.todoLists.delete(sessionId);
    this.replHistory.clearSession(sessionId);
    for (const [id, rec] of [...this.bgProcesses.entries()]) {
      if (rec.sessionId !== sessionId) continue;
      if (rec.exitCode === null) {
        terminateBgProcess(rec);
      } else {
        this.bgProcesses.delete(id);
        activeBgProcessesGlobal.delete(rec);
      }
    }
  }

  clearAll(): void {
    this.undoStacks.clear();
    this.todoLists.clear();
    this.replHistory.clear();
    for (const [id, rec] of [...this.bgProcesses.entries()]) {
      if (rec.exitCode === null) {
        terminateBgProcess(rec);
      } else {
        this.bgProcesses.delete(id);
        activeBgProcessesGlobal.delete(rec);
      }
    }
  }
}

const activeBgProcessesGlobal = new Set<BackgroundProcessRecord>();

function signalBgProcessTree(rec: BackgroundProcessRecord, sig: NodeJS.Signals): void {
  if (process.platform !== 'win32' && rec.proc.pid > 0) {
    try { process.kill(-rec.proc.pid, sig); } catch { /* not a process group leader; fall back below */ }
  }
  try { rec.proc.kill(sig); } catch { /* already exited */ }
}

function terminateBgProcess(rec: BackgroundProcessRecord): void {
  rec.stopping = true;
  signalBgProcessTree(rec, 'SIGTERM');
  if (!rec.killTimer && rec.exitCode === null) {
    rec.killTimer = setTimeout(() => {
      rec.killTimer = undefined;
      if (rec.exitCode === null) {
        signalBgProcessTree(rec, 'SIGKILL');
        rec.streamAbort.abort();
      }
    }, 1_500);
    unrefTimer(rec.killTimer);
  }
}

/** Terminate all spawned background tool processes cleanly (e.g. on daemon shutdown). */
export function stopAllBackgroundProcesses(): void {
  for (const rec of [...activeBgProcessesGlobal]) {
    terminateBgProcess(rec);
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

/**
 * Strictly O(N) linear DuckDuckGo HTML anchor extractor (eliminates cubic regex backtracking).
 */
function extractDuckDuckGoResultsLinear(
  html: string,
  limit: number,
): Array<{ readonly title: string; readonly href: string }> {
  const results: Array<{ readonly title: string; readonly href: string }> = [];
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < html.length && results.length < limit) {
    const openIdx = lower.indexOf('<a', pos);
    if (openIdx === -1) break;
    const afterTag = html[openIdx + 2];
    if (afterTag !== ' ' && afterTag !== '\t' && afterTag !== '\n' && afterTag !== '\r' && afterTag !== '\f') {
      pos = openIdx + 2;
      continue;
    }
    const tagEnd = html.indexOf('>', openIdx + 2);
    if (tagEnd === -1) break;
    const closeIdx = lower.indexOf('</a>', tagEnd + 1);
    if (closeIdx === -1) break;
    pos = closeIdx + 4;

    // Parse attributes linearly within html[openIdx + 2 .. tagEnd)
    let isResultClass = false;
    let href: string | undefined;
    let i = openIdx + 2;
    while (i < tagEnd) {
      while (i < tagEnd && /\s/.test(html[i]!)) i += 1;
      if (i >= tagEnd) break;
      if (html[i] === '/') {
        i += 1;
        continue;
      }
      const iterStart = i;
      const nameStart = i;
      while (i < tagEnd && !/[\s=/>]/.test(html[i]!)) i += 1;
      const attrName = lower.slice(nameStart, i);
      while (i < tagEnd && /\s/.test(html[i]!)) i += 1;
      let attrVal = '';
      if (i < tagEnd && html[i] === '=') {
        i += 1;
        while (i < tagEnd && /\s/.test(html[i]!)) i += 1;
        if (i < tagEnd && (html[i] === '"' || html[i] === "'")) {
          const quote = html[i]!;
          i += 1;
          const valStart = i;
          const valEnd = html.indexOf(quote, i);
          if (valEnd === -1 || valEnd > tagEnd) {
            attrVal = html.slice(valStart, tagEnd);
            i = tagEnd;
          } else {
            attrVal = html.slice(valStart, valEnd);
            i = valEnd + 1;
          }
        } else {
          const valStart = i;
          while (i < tagEnd && !/[\s>]/.test(html[i]!)) i += 1;
          attrVal = html.slice(valStart, i);
        }
      }
      if (attrName === 'class') {
        const classes = attrVal.split(/\s+/);
        if (classes.includes('result__a')) isResultClass = true;
      } else if (attrName === 'href' && attrVal.length > 0) {
        href = attrVal;
      }
      if (i <= iterStart) {
        i = iterStart + 1;
      }
    }

    if (isResultClass && href) {
      const title = stripHtmlTagsLinear(html.slice(tagEnd + 1, closeIdx));
      results.push({ title, href });
    }
  }
  return results;
}

export interface DelegateToolPlacement {
  readonly nodeId?: string | undefined;
  readonly requiredCapabilities?: readonly string[] | undefined;
  readonly fallbackLocal?: boolean | undefined;
}

export interface DelegateToolRequest {
  readonly parentSessionId: string;
  readonly title: string;
  readonly prompt: string;
  readonly driverId?: string | undefined;
  readonly model?: string | undefined;
  readonly targetNodeId?: string | undefined;
  readonly placement?: DelegateToolPlacement | undefined;
}

export interface DelegateToolResponse {
  readonly sessionId: string;
  readonly status: string;
  readonly summary?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly hostNodeId?: string | undefined;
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
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
}

export function createBuiltinCoreTools(options?: {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly runContainedImpl?: typeof runContained | undefined;
  readonly onDelegate?: ((req: DelegateToolRequest) => Promise<DelegateToolResponse>) | undefined;
  readonly onDelegateWait?: ((req: DelegateWaitRequest) => Promise<DelegateWaitResponse>) | undefined;
  readonly sessionState?: CoreToolSessionState | undefined;
  readonly secretRefStore?: OneUseSecretRefStore | undefined;
}): CoreToolDefinition[] {
  const env = options?.env ?? process.env;
  const secretResolver = options?.secretResolver;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const dnsLookupFn = options?.dnsLookupFn;
  const runContainedFn = options?.runContainedImpl ?? runContained;
  const unresolvedSecretRefRe = /^(?:(?:Bearer|Basic|Token)\s+)?(?:(?:op|secret|goodvibes):\/\/|secret-ref:)/i;
  const sanitizeSecretCandidate = (raw: string | undefined): string | undefined => {
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    if (!trimmed || unresolvedSecretRefRe.test(trimmed)) return undefined;
    return trimmed;
  };
  const lookupSecret = (key: string): string | undefined => {
    let resolved: string | undefined;
    try {
      resolved = sanitizeSecretCandidate(secretResolver?.(key));
    } catch {
      resolved = undefined;
    }
    if (resolved !== undefined) return resolved;
    return sanitizeSecretCandidate(env[key]);
  };

  const sessionState = options?.sessionState ?? new CoreToolSessionState();
  const undoStacks = sessionState.undoStacks;
  const turnedDown = sessionState.turnedDown;
  const todoLists = sessionState.todoLists;
  const bgProcesses = sessionState.bgProcesses;

  interface FileIdentity {
    readonly dev: number;
    readonly ino: number;
    readonly size: number;
    readonly mtimeMs: number;
    readonly mode: number;
  }

  const fileIdentityFromStat = (st: ReturnType<typeof fstatSync>): FileIdentity => ({
    dev: Number(st.dev),
    ino: Number(st.ino),
    size: Number(st.size),
    mtimeMs: Number(st.mtimeMs),
    mode: Number(st.mode) & 0o777,
  });

  const sameFileIdentity = (a: FileIdentity, b: FileIdentity): boolean =>
    a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

  type BoundedNoFollowReadResult =
    | { readonly ok: true; readonly bytes: Buffer; readonly identity: FileIdentity }
    | { readonly ok: false; readonly reason: 'missing' | 'symlink' | 'directory' | 'not-regular-file' | 'too-large' | 'io'; readonly error: string };

  const readRegularFileNoFollowBounded = (
    fullPath: string,
    maxBytes: number,
    label: string,
    actionLabel = 'read',
  ): BoundedNoFollowReadResult => {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(fullPath, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: false, reason: 'missing', error: `File not found: "${label}". Use \`glob\` to locate the exact path in the workspace.` };
      }
      if (code === 'ELOOP') {
        return { ok: false, reason: 'symlink', error: `"${label}" is a symbolic link; refusing to ${actionLabel} through symlinks.` };
      }
      if (code === 'EISDIR') {
        return { ok: false, reason: 'directory', error: `"${label}" is a directory, not a file.` };
      }
      return { ok: false, reason: 'io', error: `Unable to open "${label}": ${err instanceof Error ? err.message : String(err)}` };
    }
    try {
      const st = fstatSync(fd);
      if (st.isDirectory()) {
        return { ok: false, reason: 'directory', error: `"${label}" is a directory, not a file.` };
      }
      if (!st.isFile()) {
        return { ok: false, reason: 'not-regular-file', error: `"${label}" is not a regular file.` };
      }
      if (st.size > maxBytes) {
        return {
          ok: false,
          reason: 'too-large',
          error: `File "${label}" (${st.size} bytes) exceeds ${maxBytes} byte ${actionLabel} limit.`,
        };
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkBuf = Buffer.allocUnsafe(64 * 1024);
      while (true) {
        const n = readSync(fd, chunkBuf, 0, chunkBuf.byteLength, null);
        if (n <= 0) break;
        total += n;
        if (total > maxBytes) {
          return {
            ok: false,
            reason: 'too-large',
            error: `File "${label}" exceeds ${maxBytes} byte ${actionLabel} limit.`,
          };
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
      }
      return {
        ok: true,
        bytes: Buffer.concat(chunks, total),
        identity: fileIdentityFromStat(st),
      };
    } finally {
      closeSync(fd);
    }
  };

  const verifyFileIdentityNoFollow = (
    fullPath: string,
    expected: FileIdentity,
    label: string,
  ): { readonly ok: true } | { readonly ok: false; readonly error: string } => {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(fullPath, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        return { ok: false, error: `"${label}" was replaced with a symbolic link during edit; aborting write.` };
      }
      return { ok: false, error: `"${label}" became inaccessible during edit: ${err instanceof Error ? err.message : String(err)}` };
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        return { ok: false, error: `"${label}" is no longer a regular file; aborting write.` };
      }
      if (!sameFileIdentity(fileIdentityFromStat(st), expected)) {
        return { ok: false, error: `"${label}" changed concurrently on disk during edit; re-read and retry.` };
      }
      return { ok: true };
    } finally {
      closeSync(fd);
    }
  };

  const pushUndo = (sessionId: string, written: { readonly fullPath: string; readonly bytes: Buffer }, before: Buffer | null): void => {
    const stack = undoStacks.get(sessionId) ?? [];
    const entry = undoEntry(written.fullPath, before, written.bytes, MAX_UNDO_BYTES_PER_SESSION);
    if (!entry) return;
    stack.push(entry);
    let sessionBytes = stack.reduce((acc, e) => acc + e.bytes, 0);
    while (stack.length > MAX_UNDO_PER_SESSION || (stack.length > 1 && sessionBytes > MAX_UNDO_BYTES_PER_SESSION)) {
      const evicted = stack.shift();
      if (evicted) sessionBytes -= evicted.bytes;
    }
    touchLruMap(undoStacks, sessionId, stack, sessionState.maxSessions);
    let globalBytes = 0;
    for (const s of undoStacks.values()) {
      for (const e of s) globalBytes += e.bytes;
    }
    if (globalBytes > MAX_UNDO_BYTES_GLOBAL) {
      for (const [sid, s] of [...undoStacks.entries()]) {
        while (globalBytes > MAX_UNDO_BYTES_GLOBAL && s.length > 0) {
          if (sid === sessionId && s.length === 1) break;
          const evicted = s.shift();
          if (evicted) globalBytes -= evicted.bytes;
        }
        if (s.length === 0) undoStacks.delete(sid);
        if (globalBytes <= MAX_UNDO_BYTES_GLOBAL) break;
      }
    }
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

  const writeRegularFileSafely = (
    workspaceOrCtx: string | MultiWorkspaceContextLike,
    rawPath: string,
    content: string | Buffer,
    opts?: {
      readonly displayPath?: string | undefined;
      readonly actionLabel?: string | undefined;
      readonly expectedIdentity?: FileIdentity | undefined;
      readonly existingMode?: number | undefined;
      /** Encoding for a text, UTF-8 without it. */
      readonly encoding?: FileEncoding | undefined;
    },
  ): { readonly ok: true; readonly fullPath: string; readonly bytes: Buffer } | { readonly ok: false; readonly error: string } => {
    const label = opts?.displayPath ?? rawPath;
    const actionLabel = opts?.actionLabel ?? 'write';
    const encoding = opts?.encoding ?? 'utf8';
    const encoded = typeof content === 'string' ? encodeFileText(content, encoding) : { ok: true as const, bytes: content };
    if (!encoded.ok) {
      const some = encoded.missing.slice(0, 5).map((c) => `"${c}"`).join(', ');
      return { ok: false, error: `"${label}" is saved as ${encodingName(encoding)}, which has no ${some}. Nothing was changed. Use other characters, or convert the file to UTF-8 first.` };
    }
    const wsCtx: MultiWorkspaceContextLike = typeof workspaceOrCtx === 'string'
      ? { workspaceRoot: workspaceOrCtx }
      : workspaceOrCtx;
    const preCheck = inspectMultiWorkspacePathNoSymlinks(wsCtx, rawPath, {
      displayPath: label,
      actionLabel,
      requireWritable: true,
    });
    if (!preCheck.ok) {
      return { ok: false, error: preCheck.error };
    }
    const matchedRoot = preCheck.matchedRoot;
    const absRoot = resolve(matchedRoot);
    let canonicalRoot = absRoot;
    try {
      canonicalRoot = realpathSync(absRoot);
    } catch {
      // Workspace root may not exist yet
    }
    const preResolved = resolve(preCheck.fullPath);
    if (preResolved === absRoot || preResolved === canonicalRoot) {
      return { ok: false, error: `"${label}" is the workspace root directory, not a file.` };
    }
    mkdirSync(dirname(preCheck.fullPath), { recursive: true });
    const postMkdirCheck = inspectMultiWorkspacePathNoSymlinks(wsCtx, rawPath, {
      displayPath: label,
      actionLabel,
      requireWritable: true,
    });
    if (!postMkdirCheck.ok) {
      return { ok: false, error: postMkdirCheck.error };
    }
    const postResolved = resolve(postMkdirCheck.fullPath);
    if (postResolved === absRoot || postResolved === canonicalRoot) {
      return { ok: false, error: `"${label}" is the workspace root directory, not a file.` };
    }
    if (opts?.expectedIdentity) {
      const idCheck = verifyFileIdentityNoFollow(postMkdirCheck.fullPath, opts.expectedIdentity, label);
      if (!idCheck.ok) {
        return { ok: false, error: idCheck.error };
      }
    }
    const mode = opts?.existingMode && opts.existingMode > 0
      ? opts.existingMode
      : (postMkdirCheck.stat ? ((Number(postMkdirCheck.stat.mode) & 0o777) || 0o644) : 0o644);
    writeFileAtomic(postMkdirCheck.fullPath, encoded.bytes, {
      mode,
      ensurePrivateParent: false,
    });
    return { ok: true, fullPath: postMkdirCheck.fullPath, bytes: encoded.bytes };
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
      const inspected = inspectMultiWorkspacePathNoSymlinks(ctx, input.path, {
        requireExisting: true,
        actionLabel: 'read',
      });
      if (!inspected.ok) {
        if (inspected.reason === 'directory') {
          const fullDir = resolveMultiWorkspaceTarget(ctx, input.path).resolvedPath;
          let entries: string[] = [];
          try {
            entries = readdirSync(fullDir).filter((e) => !IGNORE_DIRS.has(e)).sort().slice(0, 50);
          } catch {
            entries = [];
          }
          return {
            ok: false,
            output: '',
            error: `"${input.path}" is a directory, not a file. Entries (${entries.length}): ${entries.join(', ')}. Use \`glob\` or read a specific file inside it.`,
          };
        }
        return { ok: false, output: '', error: inspected.error };
      }
      const full = inspected.fullPath;
      const extMatch = /\.[a-z0-9]+$/i.exec(full);
      const mime = extMatch ? IMAGE_MIME_BY_EXT[extMatch[0].toLowerCase()] : undefined;
      if (mime) {
        const mediaRead = readRegularFileNoFollowBounded(full, MAX_IMAGE_READ_BYTES, input.path, 'read');
        if (!mediaRead.ok) {
          return {
            ok: false,
            output: '',
            error: mediaRead.reason === 'too-large'
              ? `Media file exceeds ${MAX_IMAGE_READ_BYTES} byte limit`
              : mediaRead.error,
          };
        }
        const b64 = mediaRead.bytes.toString('base64');
        // Return concise metadata as text and pass binary media out-of-band in `images` so LLM text tokens are never flooded with base64
        return {
          ok: true,
          output: `Attached ${mime} file "${input.path}" (${mediaRead.bytes.byteLength} bytes) as structured multimodal input.`,
          images: [{ mimeType: mime, dataBase64: b64, path: input.path }],
          summary: `${input.path} (${mime}, ${mediaRead.bytes.byteLength} bytes)`,
        };
      }
      const textRead = readRegularFileNoFollowBounded(full, MAX_TEXT_READ_BYTES, input.path, 'read');
      if (!textRead.ok) {
        return {
          ok: false,
          output: '',
          error: textRead.reason === 'too-large'
            ? `${textRead.error} Use \`grep\` or \`exec\` to inspect slices of very large files.`
            : textRead.error,
        };
      }
      const raw = readableFileText(textRead.bytes);
      // Redact full file text (preserving exact line count) BEFORE slicing/line-numbering
      // so multi-line PEM private keys and multi-line vault secrets cannot be leaked via startLine >= 2.
      const redactedFull = redactTextPreservingLines(raw, ctx.secretValuesProvider?.());
      const lines = redactedFull.split('\n');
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
      const numberedBody = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`).join('\n');
      const capped = truncateHeadTail(numberedBody, MAX_READ_OUTPUT_CHARS);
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
        shown: { kind: 'code', text: lines.slice(start - 1, end).join('\n'), path: input.path, firstLine: start },
      };
    },
  };

  const writeTool: CoreToolDefinition<{ path: string; content: string }> = {
    name: 'write',
    riskClass: 'write',
    takesSecrets: { fields: ['content'] },
    description: 'Create or overwrite a file inside the workspace (snapshots previous content for undo_edit).',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      content: z.string().describe('Full text content to write'),
    }),
    describeActivity(input) {
      return { label: `Writing ${input.path}`, detail: input.path, targetPaths: [input.path] };
    },
    async execute(input, ctx) {
      const inspected = inspectMultiWorkspacePathNoSymlinks(ctx, input.path, {
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'write',
        requireWritable: true,
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const full = inspected.fullPath;
      let existingPrev: Buffer | null = null;
      let existingText = '';
      let encoding: FileEncoding = 'utf8';
      let existingMode: number | undefined;
      if (inspected.stat) {
        const prevRead = readRegularFileNoFollowBounded(full, MAX_TEXT_READ_BYTES, input.path, 'write');
        if (!prevRead.ok) {
          if (prevRead.reason !== 'missing') {
            return { ok: false, output: '', error: prevRead.error };
          }
        } else {
          existingPrev = prevRead.bytes;
          existingMode = prevRead.identity.mode;
          const previous = decodeFileText(prevRead.bytes);
          existingText = previous.text;
          // A whole new text may need characters the old encoding doesn't have. Then it becomes UTF-8.
          if (previous.encoding !== 'utf8-mixed' && encodeFileText(input.content, previous.encoding).ok) encoding = previous.encoding;
        }
      }
      const file = new HiddenText(existingText, ctx.secretValuesProvider?.(), [input.content]);
      file.change([{ start: 0, end: file.text.length, text: input.content }]);
      const content = file.result((text) => turnedDown.isRepeated(ctx.sessionId, full, text));
      if (!content.ok) {
        return { ok: false, output: '', error: content.error };
      }
      const written = writeRegularFileSafely(ctx, input.path, content.text, {
        actionLabel: 'write',
        existingMode,
        encoding,
      });
      if (!written.ok) {
        return { ok: false, output: '', error: written.error };
      }
      pushUndo(ctx.sessionId, written, existingPrev);
      return {
        ok: true,
        output: `Wrote ${written.bytes.byteLength} bytes to ${input.path}${encoding === 'utf8' ? '' : ` (still as ${encodingName(encoding)})`}`,
        summary: input.path,
        shown: shownChange(ctx, input.path, existingText, content.text),
      };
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
    takesSecrets: EDIT_TAKES_SECRETS,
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
      const inspected = inspectMultiWorkspacePathNoSymlinks(ctx, input.path, {
        requireExisting: true,
        requireWritable: true,
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'edit',
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const full = inspected.fullPath;
      const origRead = readRegularFileNoFollowBounded(full, MAX_TEXT_READ_BYTES, input.path, 'edit');
      if (!origRead.ok) {
        return { ok: false, output: '', error: origRead.error };
      }
      const { text: original, encoding } = decodeFileText(origRead.bytes);
      const originalIdentity = origRead.identity;
      if (full.toLowerCase().endsWith('.ipynb')) {
        let parsedNotebook: { cells?: Array<{ source?: string | string[] }> } | undefined;
        try {
          const parsed = JSON.parse(original) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { cells?: unknown }).cells)) {
            parsedNotebook = parsed as { cells: Array<{ source?: string | string[] }> };
          }
        } catch {
          // Malformed notebook JSON falls through to plain text edit below
        }
        if (parsedNotebook && Array.isArray(parsedNotebook.cells)) {
          const nb = parsedNotebook;
          const nbCells = parsedNotebook.cells;
          const effOccurrence: EditOccurrence | undefined = input.occurrence ?? (input.replaceAll ? 'all' : undefined);
          const findAllPositions = (haystack: string, needle: string): number[] => {
            const positions: number[] = [];
            if (!needle) return positions;
            let from = 0;
            while (from <= haystack.length) {
              const p = haystack.indexOf(needle, from);
              if (p < 0) break;
              positions.push(p);
              from = p + needle.length;
            }
            return positions;
          };
          const pickOccurrenceIndices = (total: number): { readonly ok: true; readonly indices: number[] } | { readonly ok: false; readonly error: string } => {
            if (total === 0) return { ok: false, error: 'Target not found in notebook.' };
            if (effOccurrence === 'all') return { ok: true, indices: Array.from({ length: total }, (_, i) => i) };
            if (effOccurrence === 'first') return { ok: true, indices: [0] };
            if (effOccurrence === 'last') return { ok: true, indices: [total - 1] };
            if (typeof effOccurrence === 'number') {
              if (effOccurrence < 1 || effOccurrence > total) {
                return { ok: false, error: `Requested occurrence ${effOccurrence} out of range (matched ${total} times).` };
              }
              return { ok: true, indices: [effOccurrence - 1] };
            }
            if (total > 1) {
              return { ok: false, error: `Ambiguous notebook edit: target matched ${total} times. Pass cellIndex, occurrence, or replaceAll: true.` };
            }
            return { ok: true, indices: [0] };
          };
          const sourceOf = (c: { source?: string | string[] }): string => (Array.isArray(c.source) ? c.source.join('') : (c.source ?? ''));
          const openCell = (c: { source?: string | string[] }, find: string | undefined, repl: string): HiddenText =>
            new HiddenText(sourceOf(c), ctx.secretValuesProvider?.(), [find, repl]);
          const replaceSelectedPositions = (
            cellText: HiddenText,
            positions: readonly number[],
            needleLen: number,
            repl: string,
          ): ReturnType<HiddenText['result']> => {
            const error = cellText.change(positions.map((pos) => ({ start: pos, end: pos + needleLen, text: repl })));
            return error === undefined
              ? cellText.result((text) => turnedDown.isRepeated(ctx.sessionId, full, text))
              : { ok: false, error };
          };

          if (input.cellIndex !== undefined) {
            const cell = nbCells[input.cellIndex];
            if (!cell) return { ok: false, output: '', error: `Notebook cell ${input.cellIndex} out of range (0..${nbCells.length - 1})` };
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
            const cellText = openCell(cell, resolvedTexts.find, replacementText);
            let nextSrc: ReturnType<HiddenText['result']>;
            if (hasTarget) {
              const positions = findAllPositions(cellText.text, resolvedTexts.find);
              if (positions.length === 0) return { ok: false, output: '', error: `Target not found in notebook cell ${input.cellIndex}` };
              const picked = pickOccurrenceIndices(positions.length);
              if (!picked.ok) return { ok: false, output: '', error: picked.error };
              const selectedPos = picked.indices.map((i) => positions[i]!);
              nextSrc = replaceSelectedPositions(cellText, selectedPos, resolvedTexts.find.length, replacementText);
            } else {
              nextSrc = replaceSelectedPositions(cellText, [0], cellText.text.length, replacementText);
            }
            if (!nextSrc.ok) return { ok: false, output: '', error: nextSrc.error };
            cell.source = nextSrc.text.split(/(?<=\n)/);
            const nextNotebook = `${JSON.stringify(nb, null, 1)}\n`;
            const written = writeRegularFileSafely(ctx, input.path, nextNotebook, {
              actionLabel: 'edit',
              expectedIdentity: originalIdentity,
              existingMode: originalIdentity.mode,
              encoding,
            });
            if (!written.ok) return { ok: false, output: '', error: written.error };
            pushUndo(ctx.sessionId, written, origRead.bytes);
            return {
              ok: true,
              output: `Updated notebook ${input.path} cell ${input.cellIndex}`,
              summary: `${input.path}[${input.cellIndex}]`,
              shown: shownChange(ctx, input.path, original, nextNotebook),
            };
          }
          if (!input.target && !input.find_base64) {
            return { ok: false, output: '', error: 'target, find_base64, or cellIndex is required for notebook edits' };
          }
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
          const allOccurrences: Array<{ readonly cellIdx: number; readonly pos: number }> = [];
          const cellTexts = nbCells.map((c) => openCell(c, nbFind, nbReplace));
          for (let idx = 0; idx < nbCells.length; idx += 1) {
            for (const pos of findAllPositions(cellTexts[idx]!.text, nbFind)) {
              allOccurrences.push({ cellIdx: idx, pos });
            }
          }
          if (allOccurrences.length === 0) {
            return { ok: false, output: '', error: `Target not found in notebook ${input.path} cells.` };
          }
          const picked = pickOccurrenceIndices(allOccurrences.length);
          if (!picked.ok) {
            return { ok: false, output: '', error: picked.error };
          }
          const byCell = new Map<number, number[]>();
          for (const occIdx of picked.indices) {
            const occ = allOccurrences[occIdx]!;
            const list = byCell.get(occ.cellIdx) ?? [];
            list.push(occ.pos);
            byCell.set(occ.cellIdx, list);
          }
          for (const [cellIdx, positions] of byCell.entries()) {
            const updatedSrc = replaceSelectedPositions(cellTexts[cellIdx]!, positions, nbFind.length, nbReplace);
            if (!updatedSrc.ok) return { ok: false, output: '', error: `Cell ${cellIdx}: ${updatedSrc.error}` };
            nbCells[cellIdx]!.source = updatedSrc.text.split(/(?<=\n)/);
          }
          const nextNotebook = `${JSON.stringify(nb, null, 1)}\n`;
          const written = writeRegularFileSafely(ctx, input.path, nextNotebook, {
            actionLabel: 'edit',
            expectedIdentity: originalIdentity,
            existingMode: originalIdentity.mode,
            encoding,
          });
          if (!written.ok) return { ok: false, output: '', error: written.error };
          pushUndo(ctx.sessionId, written, origRead.bytes);
          const firstCell = allOccurrences[picked.indices[0]!]!.cellIdx;
          const replCount = picked.indices.length;
          return {
            ok: true,
            output: `Updated notebook ${input.path} (cell ${firstCell}, ${replCount} replacement${replCount === 1 ? '' : 's'})`,
            summary: input.path,
            shown: shownChange(ctx, input.path, original, nextNotebook),
          };
        }
      }
      if (!input.target && !input.find_base64) {
        return { ok: false, output: '', error: 'target or find_base64 is required for non-notebook edits' };
      }
      const texts = resolveEditText({
        find: input.target,
        find_base64: input.find_base64,
        replace: input.replacement,
        replace_base64: input.replace_base64,
      });
      // `\[REDACTED\]` in a pattern means the word as well.
      const file = new HiddenText(original, ctx.secretValuesProvider?.(), texts.ok
        ? [texts.find.replaceAll('\\[', '['), texts.replace, input.hints?.after, input.hints?.before]
        : []);
      const computed = await computeSingleEdit(
        file.text,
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
        {
          judgmentPort: ctx.judgmentPort,
          secretValues: ctx.secretValuesProvider?.(),
          signal: ctx.signal,
        },
      );
      if (computed.status !== 'applied' || computed.changes === undefined) {
        return { ok: false, output: '', error: computed.error ?? `Edit failed (${computed.status}) in ${input.path}` };
      }
      const cutsInto = file.change(computed.changes);
      const updated = cutsInto === undefined
        ? file.result((text) => turnedDown.isRepeated(ctx.sessionId, full, text))
        : { ok: false as const, error: cutsInto };
      if (!updated.ok) {
        return { ok: false, output: '', error: updated.error };
      }
      const written = writeRegularFileSafely(ctx, input.path, updated.text, {
        actionLabel: 'edit',
        expectedIdentity: originalIdentity,
        existingMode: originalIdentity.mode,
        encoding,
      });
      if (!written.ok) {
        return { ok: false, output: '', error: written.error };
      }
      pushUndo(ctx.sessionId, written, origRead.bytes);
      const warnSuffix = computed.warnings.length > 0 ? `\nWarnings:\n- ${computed.warnings.join('\n- ')}` : '';
      return {
        ok: true,
        output: `Updated ${input.path} (${computed.replacements} replacement${computed.replacements === 1 ? '' : 's'})${warnSuffix}`,
        summary: input.path,
        shown: shownChange(ctx, input.path, original, updated.text),
      };
    },
  };

  const multiEditTool: CoreToolDefinition<{
    path: string;
    edits: Array<{ target: string; replacement: string; replaceAll?: boolean | undefined }>;
  }> = {
    name: 'multi_edit',
    riskClass: 'write',
    takesSecrets: EDIT_TAKES_SECRETS,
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
      const inspected = inspectMultiWorkspacePathNoSymlinks(ctx, input.path, {
        requireExisting: true,
        requireWritable: true,
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'edit',
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const full = inspected.fullPath;
      const origRead = readRegularFileNoFollowBounded(full, MAX_TEXT_READ_BYTES, input.path, 'edit');
      if (!origRead.ok) {
        return { ok: false, output: '', error: origRead.error };
      }
      const { text: original, encoding } = decodeFileText(origRead.bytes);
      const file = new HiddenText(original, ctx.secretValuesProvider?.(), input.edits.flatMap((e) => [e.target, e.replacement]));
      for (let i = 0; i < input.edits.length; i += 1) {
        const e = input.edits[i]!;
        const parts = file.text.split(e.target);
        const count = parts.length - 1;
        if (count === 0) {
          return { ok: false, output: '', error: `Edit #${i + 1} target not found in ${input.path}; no edits applied.` };
        }
        if (count > 1 && !e.replaceAll) {
          return { ok: false, output: '', error: `Edit #${i + 1} matched ${count} times in ${input.path}; add context or set replaceAll.` };
        }
        let at = 0;
        const cutsInto = file.change(parts.slice(0, -1).map((part) => {
          const start = at + part.length;
          at = start + e.target.length;
          return { start, end: at, text: e.replacement };
        }));
        if (cutsInto !== undefined) return { ok: false, output: '', error: `Edit #${i + 1}: ${cutsInto}` };
      }
      const updated = file.result((text) => turnedDown.isRepeated(ctx.sessionId, full, text));
      if (!updated.ok) {
        return { ok: false, output: '', error: updated.error };
      }
      const working = updated.text;
      const written = writeRegularFileSafely(ctx, input.path, working, {
        actionLabel: 'edit',
        expectedIdentity: origRead.identity,
        existingMode: origRead.identity.mode,
        encoding,
      });
      if (!written.ok) {
        return { ok: false, output: '', error: written.error };
      }
      pushUndo(ctx.sessionId, written, origRead.bytes);
      return {
        ok: true,
        output: `Applied ${input.edits.length} edits to ${input.path}`,
        summary: `${input.path} (${input.edits.length} edits)`,
        shown: shownChange(ctx, input.path, original, working),
      };
    },
  };

  const undoEditTool: CoreToolDefinition<{ path?: string | undefined }> = {
    name: 'undo_edit',
    riskClass: 'write',
    description: 'Take back your most recent edit of a file (or of the last edited file in this session). Later changes to other lines are kept.',
    inputSchema: z.object({
      path: z.string().optional().describe('Optional workspace file path to restore; defaults to most recently edited file'),
    }),
    describeActivity(input, actCtx) {
      if (input.path) {
        return {
          label: `Undoing edit on ${input.path}`,
          detail: input.path,
          targetPaths: [input.path],
        };
      }
      const formatTarget = (absPath: string): string => {
        if (actCtx?.workspaceRoot) {
          try {
            const canonicalRoot = assertWithinWorkspace(actCtx.workspaceRoot, '.');
            const rel = relative(canonicalRoot, absPath);
            if (rel && !escapesWorkspaceRelative(rel)) return rel;
          } catch { /* fall through to absPath */ }
        }
        return absPath;
      };
      const inferredTargets: string[] = [];
      if (actCtx?.sessionId) {
        const stack = undoStacks.get(actCtx.sessionId);
        const top = stack?.[stack.length - 1];
        if (top) inferredTargets.push(formatTarget(top.path));
      } else {
        const seen = new Set<string>();
        const stacks = [...undoStacks.values()];
        for (let i = stacks.length - 1; i >= 0; i -= 1) {
          const stack = stacks[i]!;
          const top = stack[stack.length - 1];
          if (!top) continue;
          const formatted = formatTarget(top.path);
          if (!seen.has(formatted)) {
            seen.add(formatted);
            inferredTargets.push(formatted);
          }
        }
      }
      const primary = inferredTargets[0];
      return {
        label: `Undoing edit${primary ? ` on ${primary}` : ''}`,
        detail: primary,
        ...(inferredTargets.length > 0 ? { targetPaths: inferredTargets } : {}),
      };
    },
    async execute(input, ctx) {
      const stack = undoStacks.get(ctx.sessionId);
      if (!stack || stack.length === 0) {
        return { ok: false, output: '', error: 'No edit snapshots available to undo in this session.' };
      }
      let wanted: string | undefined;
      if (input.path) {
        const checkedWanted = inspectMultiWorkspacePathNoSymlinks(ctx, input.path, {
          actionLabel: 'restore',
          requireWritable: true,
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
      // Re-validate entry.path is still inside an allowed writable workspace root and non-symlink BEFORE splicing
      let rel = entry.path;
      let inspected: WorkspacePathInspection;
      try {
        const wsRoots = resolveWorkspaceRoots(ctx);
        for (const rootCandidate of wsRoots.allRoots) {
          try {
            const canonRoot = assertWithinWorkspace(rootCandidate, '.');
            const candidateRel = relative(canonRoot, entry.path);
            if (candidateRel && !escapesWorkspaceRelative(candidateRel)) {
              rel = candidateRel;
              break;
            }
          } catch {
            // Try next root
          }
        }
        inspected = inspectMultiWorkspacePathNoSymlinks(ctx, entry.path, {
          displayPath: rel,
          actionLabel: 'restore',
          requireWritable: true,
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
      rel = relative(inspected.matchedRoot, entry.path);
      if (entry.before === null) {
        stack.splice(idx, 1);
        if (stack.length === 0) undoStacks.delete(ctx.sessionId);
        return { ok: false, output: '', error: `File ${rel} did not exist before write; delete manually if desired.` };
      }
      const current = readRegularFileNoFollowBounded(entry.path, MAX_TEXT_READ_BYTES, rel, 'restore');
      if (!current.ok && current.reason !== 'missing') {
        return { ok: false, output: '', error: current.error };
      }
      const now = current.ok ? decodeFileText(current.bytes) : undefined;
      // Changed again since the edit: only the edit itself is taken back.
      const keepLater = current.ok && !isUnchangedSince(entry, current.bytes);
      let restored: string | Buffer = entry.before;
      if (now && keepLater) {
        const after = contentAfter(entry);
        const merged = after && takeBackChange(decodeFileText(entry.before).text, decodeFileText(after).text, now.text);
        if (merged === null) {
          return {
            ok: false,
            output: '',
            error: `The changes made to ${rel} since that edit touch the same lines or can't be told apart from it, so nothing was undone. Use \`edit\` to change it back by hand.`,
          };
        }
        restored = merged;
      }
      const written = writeRegularFileSafely(ctx, entry.path, restored, {
        displayPath: rel,
        actionLabel: 'restore',
        ...(current.ok ? { expectedIdentity: current.identity } : {}),
        ...(now ? { encoding: now.encoding } : {}),
      });
      if (!written.ok) {
        return { ok: false, output: '', error: written.error };
      }
      stack.splice(idx, 1);
      if (stack.length === 0) undoStacks.delete(ctx.sessionId);
      return {
        ok: true,
        output: keepLater
          ? `Took back the last edit of ${rel} and kept what was changed since`
          : `Restored previous content of ${rel}`,
        summary: rel,
        ...(now ? { shown: shownChange(ctx, rel, now.text, decodeFileText(written.bytes).text) } : {}),
      };
    },
  };

  const execTool: CoreToolDefinition<{
    command: string;
    cwd?: string | undefined;
    timeoutMs?: number | undefined;
    requireSandbox?: boolean | undefined;
    isolateNetwork?: boolean | undefined;
    verbosity?: ExecVerbosity | undefined;
  }> = {
    name: 'exec',
    riskClass: 'exec',
    takesSecrets: COMMAND_TAKES_SECRETS,
    description: 'Execute a shell command inside the workspace through the OS sandbox (bwrap on Linux, Seatbelt on macOS) with 4-level stream shaping.',
    inputSchema: z.object({
      command: z.string().min(1).describe('Shell command to execute'),
      cwd: z.string().optional().describe('Optional working directory inside workspace'),
      timeoutMs: z.number().int().positive().max(600_000).optional().describe('Timeout in milliseconds (default 60000)'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
      verbosity: z.enum(['count_only', 'minimal', 'standard', 'verbose']).optional().describe('Stream output shaping level (default standard)'),
    }),
    describeActivity(input) {
      const clean = redactLocalText(input.command.replace(/\s+/g, ' ').trim());
      return { label: `Running ${shortCommand(clean)}`, detail: clean, command: input.command };
    },
    async execute(input, ctx) {
      assertNoUnconsumedSecretRefs(input, 'exec tool input');
      const wsRoots = resolveWorkspaceRoots(ctx);
      const cwd = input.cwd
        ? assertWithinAnyWorkspace(wsRoots.allRoots, input.cwd).resolvedPath
        : ctx.workspaceRoot;
      const containment = resolveToolContainment(ctx, {
        requireSandbox: input.requireSandbox,
        isolateNetwork: input.isolateNetwork,
      });
      if (containment.blockedError) {
        return {
          ok: false,
          output: '',
          error: containment.blockedError,
          summary: 'containment unavailable',
        };
      }
      const timeoutMs = input.timeoutMs ?? 60_000;
      const startedAt = Date.now();
      const binds = resolveContainedWorkspaceBinds(ctx, cwd, wsRoots);
      let res: Awaited<ReturnType<typeof runContained>>;
      try {
        res = await runContainedFn(resolveShellCommandArgv(input.command), {
          cwd,
          workspaceRoot: ctx.workspaceRoot,
          ...(wsRoots.additionalRoots.length > 0 ? { additionalWorkspaceRoots: wsRoots.additionalRoots } : {}),
          ...(binds.extraRwBinds.length > 0 ? { extraRwBinds: binds.extraRwBinds } : {}),
          ...(binds.extraRoBinds.length > 0 ? { extraRoBinds: binds.extraRoBinds } : {}),
          ...(binds.readOnlyCwd ? { readOnlyCwd: true } : {}),
          useBubblewrap: true,
          ...(containment.requireBoundary ? { boundary: 'required' as const } : {}),
          ...(containment.isolateNetwork ? { isolateNetwork: true } : {}),
          timeoutMs,
          signal: ctx.signal,
        });
      } catch (err) {
        if (err instanceof ContainmentUnavailableError) {
          return {
            ok: false,
            output: '',
            error: err.message,
            summary: 'containment unavailable',
          };
        }
        throw err;
      }
      const durationMs = Date.now() - startedAt;
      const extraSecrets = ctx.secretValuesProvider?.();
      const rawOut = res.stdout ? redactTextPreservingLines(res.stdout, extraSecrets) : '';
      const rawErr = res.stderr ? redactTextPreservingLines(res.stderr, extraSecrets) : '';
      const verbosity: ExecVerbosity = input.verbosity ?? 'standard';
      // Under count_only/minimal, shape BEFORE head/tail truncation so dropped line counts reflect the full stream.
      const shapeBeforeCap = verbosity === 'count_only' || verbosity === 'minimal';
      const cappedOut = shapeBeforeCap ? { text: rawOut, truncated: false, omittedChars: 0 } : truncateHeadTail(rawOut, MAX_EXEC_OUTPUT_CHARS);
      const cappedErr = shapeBeforeCap ? { text: rawErr, truncated: false, omittedChars: 0 } : truncateHeadTail(rawErr, MAX_EXEC_OUTPUT_CHARS);
      const stdoutTruncated = cappedOut.truncated || res.truncated;
      const stderrTruncated = cappedErr.truncated || res.truncated;
      const sandboxBoundary = res.sandboxBackend ?? (res.sandboxedWithBwrap ? 'bwrap' : 'none');
      const isSandboxed = res.sandboxedWithBwrap || sandboxBoundary !== 'none';
      const containmentWarning =
        res.containmentWarning?.trim()
        || (!isSandboxed
          ? 'OS containment is unavailable on this host (no bwrap, Seatbelt, or Landlock backend); command ran unconfined on the host with a sanitized environment.'
          : undefined);
      const safeContainmentWarning = containmentWarning ? redactLocalText(containmentWarning, extraSecrets) : undefined;
      const formatted = formatExecResult(
        {
          cmd: redactLocalText(input.command, extraSecrets),
          exit_code: res.exitCode,
          success: res.exitCode === 0 && !res.timedOut && !res.aborted,
          stdout: cappedOut.text,
          stderr: cappedErr.text,
          ...(stdoutTruncated ? { stdout_truncated: true } : {}),
          ...(stderrTruncated ? { stderr_truncated: true } : {}),
          duration_ms: durationMs,
          cwd,
          sandboxed: isSandboxed,
          sandbox_boundary: sandboxBoundary,
          ...(safeContainmentWarning ? { sandbox_note: safeContainmentWarning, warnings: [safeContainmentWarning] } : {}),
          ...(res.timedOut ? { timed_out: true } : {}),
          ...(res.aborted ? { cancelled: true } : {}),
        },
        verbosity,
      );
      const warningBanner = safeContainmentWarning ? `[warning: unconfined host] ${safeContainmentWarning}` : '';
      const rawRendered =
        verbosity === 'verbose'
          ? JSON.stringify(formatted, null, 2)
          : [
              warningBanner,
              formatted.stdout ?? '',
              formatted.stderr ? `[stderr]\n${formatted.stderr}` : '',
              ...(res.newFileNotes ?? []),
            ].filter(Boolean).join('\n');
      const rendered = shapeBeforeCap ? truncateHeadTail(rawRendered, MAX_EXEC_OUTPUT_CHARS).text : rawRendered;
      if (res.aborted) {
        return {
          ok: false,
          output: rendered,
          error: 'Command cancelled.',
          summary: safeContainmentWarning ? 'cancelled (unconfined host)' : 'cancelled',
        };
      }
      if (res.exitCode !== 0 || res.timedOut) {
        const netHint = containment.isolateNetwork
          ? ` [Network isolated: this command ran offline because network isolation is active. Ask the owner to approve once with network, or widen the session security posture to allow network persistently.]`
          : '';
        return {
          ok: false,
          output: rendered,
          error: res.timedOut
            ? `Command timed out after ${Math.round(timeoutMs / 1000)}s. Increase \`timeoutMs\` or use \`bg_exec\` for long-running processes.${netHint}`
            : `Exited with code ${res.exitCode}${netHint}`,
          summary: `exit ${res.exitCode}${containment.isolateNetwork ? ' (network isolated)' : ''}${safeContainmentWarning ? ' (unconfined host)' : ''}`,
        };
      }
      return {
        ok: true,
        output: rendered || '(no output)',
        summary: safeContainmentWarning ? 'exit 0 (unconfined host)' : 'exit 0',
      };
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
      return {
        label: `Finding ${input.pattern}`,
        detail: input.pattern,
        ...(input.dir ? { targetPaths: [input.dir] } : {}),
      };
    },
    async execute(input, ctx) {
      if (input.pattern.startsWith('/') || input.pattern.split(/[\\/]/).includes('..')) {
        return { ok: false, output: '', error: `Refused unsafe glob pattern "${input.pattern}"` };
      }
      const wsRoots = resolveWorkspaceRoots(ctx);
      const scanTargets: Array<{ readonly dir: string; readonly prefixFull: boolean }> = input.dir
        ? [{ dir: assertWithinAnyWorkspace(wsRoots.allRoots, input.dir).resolvedPath, prefixFull: false }]
        : wsRoots.allRoots.map((r, i) => ({
            dir: assertSafeWorkspaceDir(r, 'workspace root'),
            prefixFull: i > 0,
          }));
      const glob = new Bun.Glob(input.pattern);
      const limit = input.maxResults ?? 200;
      const matches: string[] = [];
      const unreadable: string[] = [];
      let truncated = false;
      for (const target of scanTargets) {
        if (truncated) break;
        const found = new Set<string>();
        const take = async (files: AsyncIterable<string>): Promise<void> => {
          for await (const rel of files) {
            if (found.has(rel) || rel.split('/').some((seg) => IGNORE_DIRS.has(seg))) continue;
            let full: string;
            try {
              full = assertWithinAnyWorkspace(wsRoots.allRoots, join(target.dir, rel)).resolvedPath;
            } catch {
              continue;
            }
            if (matches.length >= limit) {
              truncated = true;
              break;
            }
            found.add(rel);
            matches.push(target.prefixFull ? full : rel);
          }
        };
        try {
          await take(glob.scan({ cwd: target.dir, dot: false }));
        } catch (err) {
          if (!isNoAccessError(err)) throw err;
          const left: string[] = [];
          await take(scanReadableFiles(target.dir, input.pattern, IGNORE_DIRS, left));
          unreadable.push(...left.map((rel) => (target.prefixFull ? join(target.dir, rel) : rel)));
        }
      }
      matches.sort();
      const body = `${matches.join('\n') || '(no matches)'}${unreadableNote(unreadable)}`;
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
      return {
        label: `Searching "${input.query}"`,
        detail: input.query,
        ...(input.dir ? { targetPaths: [input.dir] } : {}),
      };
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
      const wsRoots = resolveWorkspaceRoots(ctx);
      const searchTargets: Array<{
        readonly canonicalRoot: string;
        readonly dir: string;
        readonly prefixFull: boolean;
      }> = input.dir
        ? (() => {
            const matchedDir = assertWithinAnyWorkspace(wsRoots.allRoots, input.dir);
            return [{ canonicalRoot: matchedDir.root, dir: matchedDir.resolvedPath, prefixFull: false }];
          })()
        : wsRoots.allRoots.map((r, i) => {
            const safe = assertWithinWorkspace(r, '.');
            return { canonicalRoot: safe, dir: safe, prefixFull: i > 0 };
          });
      if (searchTargets.length === 1) {
        const only = searchTargets[0]!;
        const rootRelFromWs = relative(only.canonicalRoot, only.dir).replace(/\\/g, '/');
        if (
          rootRelFromWs
          && (isSensitiveWorkspaceFilePath(rootRelFromWs) || isSensitiveWorkspaceFilePath(`${rootRelFromWs}/_`))
        ) {
          return { ok: true, output: '(no matches)', summary: '0 matches' };
        }
      }
      const maxMatches = input.maxMatches ?? 100;
      const MAX_GREP_REDACT_READ_BYTES = 2 * 1024 * 1024;
      const extraSecrets = ctx.secretValuesProvider?.();
      const formatLine = (l: string): string => {
        const clean = redactLocalText(l, extraSecrets);
        return clean.length > MAX_GREP_LINE_CHARS ? `${sliceUtf16SafeStart(clean, MAX_GREP_LINE_CHARS)}… [line truncated]` : clean;
      };
      const rgPath = env['PATH'] !== undefined ? Bun.which('rg', { PATH: env['PATH'] }) : Bun.which('rg');
      if (rgPath) {
        type CachedRedactedFile =
          | { readonly kind: 'ok'; readonly lines: readonly string[] }
          | { readonly kind: 'too-large' }
          | { readonly kind: 'unreadable' };
        const redactedFileLinesCache = new Map<string, CachedRedactedFile>();
        const getRedactedFileLine = (
          fullFile: string,
          relPath: string,
          lineNum: number,
        ): { readonly kind: 'ok'; readonly line: string } | { readonly kind: 'too-large' } | { readonly kind: 'unreadable' } => {
          let cached = redactedFileLinesCache.get(fullFile);
          if (cached === undefined) {
            try {
              const readRes = readRegularFileNoFollowBounded(fullFile, MAX_GREP_REDACT_READ_BYTES, relPath, 'search');
              if (readRes.ok) {
                cached = {
                  kind: 'ok',
                  lines: redactTextPreservingLines(readableFileText(readRes.bytes), extraSecrets).split('\n'),
                };
              } else {
                cached = readRes.reason === 'too-large' ? { kind: 'too-large' } : { kind: 'unreadable' };
              }
            } catch {
              cached = { kind: 'unreadable' };
            }
            redactedFileLinesCache.set(fullFile, cached);
          }
          if (cached.kind !== 'ok') return cached;
          if (lineNum < 1 || lineNum > cached.lines.length) return { kind: 'unreadable' };
          return { kind: 'ok', line: cached.lines[lineNum - 1]!.replace(/\r$/, '') };
        };
        const formattedHits: string[] = [];
        const unreadable: string[] = [];
        let truncated = false;
        for (const target of searchTargets) {
          if (truncated) break;
          if (!canOpenFolder(target.dir)) {
            unreadable.push(target.prefixFull ? target.dir : input.dir ?? '.');
            continue;
          }
          const rgArgs = [rgPath, '--no-config', '--no-follow', '-n', '--no-heading', '-0', '-m', String(maxMatches + 1)];
          if (!input.regex) rgArgs.push('-F');
          if (input.glob) {
            rgArgs.push('--glob', input.glob);
          }
          // Negative sensitive-file globs MUST follow user `--glob` so user patterns cannot override them.
          for (const excl of SENSITIVE_RIPGREP_EXCLUDE_GLOBS) {
            rgArgs.push('--glob', excl);
          }
          rgArgs.push('--', input.query, '.');
          const grepBinds = resolveContainedWorkspaceBinds(ctx, target.dir, wsRoots);
          const res = await runContained(rgArgs, {
            cwd: target.dir,
            workspaceRoot: ctx.workspaceRoot,
            ...(wsRoots.additionalRoots.length > 0 ? { additionalWorkspaceRoots: wsRoots.additionalRoots } : {}),
            ...(grepBinds.extraRwBinds.length > 0 ? { extraRwBinds: grepBinds.extraRwBinds } : {}),
            ...(grepBinds.extraRoBinds.length > 0 ? { extraRoBinds: grepBinds.extraRoBinds } : {}),
            ...(grepBinds.readOnlyCwd ? { readOnlyCwd: true } : {}),
            signal: ctx.signal,
            timeoutMs: 15_000,
          });
          if (res.timedOut) {
            return { ok: false, output: '', error: 'grep search timed out after 15s; narrow `dir` or `glob`.' };
          }
          if (res.exitCode >= 2) {
            // It also ends like this when all went well but for a few files and folders it may not open.
            const left = unreadableInRipgrepMessages(res.stderr).filter((rel) => !isSensitiveWorkspaceFilePath(rel));
            if (left.length === 0) {
              return { ok: false, output: '', error: redactLocalText(res.stderr.trim() || `rg failed with exit code ${res.exitCode}`, extraSecrets) };
            }
            unreadable.push(...left.map((rel) => (target.prefixFull ? join(target.dir, rel) : rel)));
          }
          const rawLines = res.stdout.length > 0 ? res.stdout.split('\n') : [];
          if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
          for (const rawLine of rawLines) {
            const nullIdx = rawLine.indexOf('\0');
            if (nullIdx <= 0) continue;
            const rawFile = rawLine.slice(0, nullIdx);
            const rest = rawLine.slice(nullIdx + 1).replace(/\r$/, '');
            const colonIdx = rest.indexOf(':');
            if (colonIdx <= 0) continue;
            const lineNumStr = rest.slice(0, colonIdx);
            if (!/^\d+$/.test(lineNumStr)) continue;
            const relFile = rawFile.replace(/^\.\//, '');
            const lineNum = Number.parseInt(lineNumStr, 10);
            let fullFile: string;
            try {
              fullFile = assertWithinWorkspace(target.dir, relFile);
              assertWithinWorkspace(target.canonicalRoot, fullFile);
            } catch {
              continue;
            }
            const wsRel = relative(target.canonicalRoot, fullFile).replace(/\\/g, '/');
            if (isSensitiveWorkspaceFilePath(wsRel)) continue;
            const redactedRes = getRedactedFileLine(fullFile, relFile, lineNum);
            if (redactedRes.kind === 'unreadable') continue;
            if (formattedHits.length >= maxMatches) {
              truncated = true;
              break;
            }
            const displayFile = target.prefixFull ? fullFile : relFile;
            if (redactedRes.kind === 'too-large') {
              formattedHits.push(`${displayFile}:${lineNum}:[skipped: file exceeds redaction read limit]`);
            } else {
              formattedHits.push(`${displayFile}:${lineNum}:${formatLine(redactedRes.line)}`);
            }
          }
        }
        const body = `${formattedHits.join('\n') || '(no matches)'}${redactLocalText(unreadableNote(unreadable), extraSecrets)}`;
        return {
          ok: true,
          output: truncated ? `${body}\n[Truncated at ${maxMatches} matches. Narrow \`dir\`, \`glob\`, or query to see more.]` : body,
          summary: `${formattedHits.length} matches${truncated ? ` (capped at ${maxMatches})` : ''}`,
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
      const unreadable: string[] = [];
      let truncated = false;
      const walk = (baseDir: string, canonRoot: string, dir: string, prefixFull: boolean): void => {
        if (truncated) return;
        let entries: string[];
        try {
          entries = readdirSync(dir);
        } catch (err) {
          if (isNoAccessError(err)) unreadable.push(prefixFull ? dir : relative(baseDir, dir) || '.');
          return;
        }
        for (const entry of entries) {
          if (IGNORE_DIRS.has(entry) || entry.startsWith('.')) continue;
          const full = join(dir, entry);
          let st: ReturnType<typeof lstatSync>;
          try { st = lstatSync(full); } catch { continue; }
          if (st.isSymbolicLink()) continue;
          const wsRel = relative(canonRoot, full).replace(/\\/g, '/');
          if (st.isDirectory()) {
            if (isSensitiveWorkspaceFilePath(`${wsRel}/_`)) continue;
            walk(baseDir, canonRoot, full, prefixFull);
          } else if (st.isFile() && st.size <= 512 * 1024) {
            const rel = relative(baseDir, full).replace(/\\/g, '/');
            if (isSensitiveWorkspaceFilePath(wsRel)) continue;
            if (fileGlob && !fileGlob.match(rel) && !fileGlob.match(entry)) continue;
            const fileRead = readRegularFileNoFollowBounded(full, 512 * 1024, rel, 'search');
            if (!fileRead.ok) {
              if (fileRead.reason === 'io') unreadable.push(prefixFull ? full : rel);
              continue;
            }
            // Redact full file preserving line indices BEFORE matching so multi-line PEM/secrets never leak.
            const redactedFile = redactTextPreservingLines(readableFileText(fileRead.bytes), extraSecrets);
            const lines = redactedFile.split('\n');
            const displayFile = prefixFull ? full : rel;
            for (let i = 0; i < lines.length; i += 1) {
              const line = lines[i]!;
              if (matcher ? matcher.test(line) : line.includes(input.query)) {
                if (hits.length >= maxMatches) {
                  truncated = true;
                  return;
                }
                hits.push(`${displayFile}:${i + 1}:${formatLine(line)}`);
              }
            }
          }
        }
      };
      for (const target of searchTargets) {
        if (truncated) break;
        walk(target.dir, target.canonicalRoot, target.dir, target.prefixFull);
      }
      const body = `${hits.join('\n') || '(no matches)'}${redactLocalText(unreadableNote(unreadable), extraSecrets)}`;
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
    takesSecrets: URL_TAKES_SECRETS,
    description: 'Fetch text content from a public HTTP/HTTPS URL (SSRF-protected, bounded read, marks session exposed).',
    inputSchema: z.object({ url: z.string().url().describe('Public HTTP or HTTPS URL') }),
    describeActivity(input) {
      const safeUrl = redactLocalText(input.url);
      return { label: `Fetching ${safeUrl}`, detail: safeUrl };
    },
    async execute(input, ctx) {
      assertNoUnconsumedSecretRefs(input, 'fetch tool input');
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
      assertNoUnconsumedSecretRefs(input, 'web_search tool input');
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
      const searchSignal = AbortSignal.any([ctx.signal, AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS)]);
      const requestPublicSearch = async (
        rawUrl: string,
        init: {
          readonly method?: string | undefined;
          readonly headers: Record<string, string>;
          readonly body?: string | undefined;
          readonly signal?: AbortSignal | undefined;
        },
      ): Promise<Response> => {
        const effectiveSignal = init.signal ?? searchSignal;
        const dest: ResolvedDestination = !useRealSearchTransport && !dnsLookupFn
          ? { url: assertSafePublicHttpsUrl(rawUrl), addresses: [] }
          : await resolveSafePublicDestination(rawUrl, dnsLookupFn, { requireHttps: true });
        const resp = useRealSearchTransport
          ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
              method: init.method ?? 'GET',
              headers: init.headers,
              ...(init.body !== undefined ? { body: init.body } : {}),
              signal: effectiveSignal,
            })
          : await fetchImpl(dest.url.toString(), {
              method: init.method ?? 'GET',
              redirect: 'error',
              headers: init.headers,
              ...(init.body !== undefined ? { body: init.body } : {}),
              signal: effectiveSignal,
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
          signal: searchSignal,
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
          signal: searchSignal,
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
          signal: searchSignal,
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
          signal: searchSignal,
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
          signal: searchSignal,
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
              signal: searchSignal,
            })
          : await fetchImpl(endpointUrl.toString(), {
              redirect: 'error',
              headers: { accept: 'application/json' },
              signal: searchSignal,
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
        signal: searchSignal,
        maxBytes: 256 * 1024,
        fetchImpl,
        dnsLookupFn,
      });
      ctx.exposure?.record(ctx.sessionId, 'web-search', 'html.duckduckgo.com');
      if (!ddg.ok) return { ok: false, output: '', error: `Web search failed: HTTP ${ddg.status}` };
      const extracted = extractDuckDuckGoResultsLinear(ddg.text, limit);
      const hits = extracted.map((r, i) => `${i + 1}. ${r.title}\n   ${r.href}`);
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
      return {
        label: `Mapping repository${input.dir ? ` (${input.dir})` : ''}`,
        detail: input.dir ?? '.',
        ...(input.dir ? { targetPaths: [input.dir] } : {}),
      };
    },
    async execute(input, ctx) {
      assertNoUnconsumedSecretRefs(input, 'repo_map tool input');
      const wsRoots = resolveWorkspaceRoots(ctx);
      const scanRoots: Array<{ readonly dir: string; readonly prefixFull: boolean }> = input.dir
        ? [{ dir: assertWithinAnyWorkspace(wsRoots.allRoots, input.dir).resolvedPath, prefixFull: false }]
        : wsRoots.allRoots.map((r, i) => ({
            dir: assertSafeWorkspaceDir(r, 'workspace root'),
            prefixFull: i > 0,
          }));
      const maxFiles = input.maxFiles ?? 80;
      const entries: string[] = [];
      const walk = (baseDir: string, dir: string, prefixFull: boolean): void => {
        if (entries.length >= maxFiles) return;
        let dirNames: string[];
        try {
          dirNames = readdirSync(dir).sort();
        } catch {
          return;
        }
        for (const name of dirNames) {
          if (IGNORE_DIRS.has(name)) continue;
          const full = join(dir, name);
          let st: ReturnType<typeof lstatSync>;
          try { st = lstatSync(full); } catch { continue; }
          if (st.isSymbolicLink()) continue;
          if (st.isDirectory()) walk(baseDir, full, prefixFull);
          else if (st.isFile() && st.size <= 256 * 1024 && /\.(?:ts|tsx|js|jsx|rs|py|go)$/.test(name)) {
            const rel = prefixFull ? full : relative(baseDir, full);
            const fileRead = readRegularFileNoFollowBounded(full, 256 * 1024, rel, 'map');
            if (!fileRead.ok) continue;
            const syms = fileRead.bytes
              .toString('utf8')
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
      for (const scan of scanRoots) {
        walk(scan.dir, scan.dir, scan.prefixFull);
        if (entries.length >= maxFiles) break;
      }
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
      return { label: input.action === 'set' ? 'Updating the plan' : 'Reading the plan' };
    },
    async execute(input, ctx) {
      const extraSecrets = ctx.secretValuesProvider?.();
      if (input.action === 'set') {
        const items: TodoItem[] = (input.items ?? []).map((it, idx) => ({
          id: it.id?.trim() || `t_${idx + 1}`,
          text: redactLocalText(it.text.trim(), extraSecrets),
          status: it.status,
        }));
        if (items.length === 0) {
          todoLists.delete(ctx.sessionId);
        } else {
          touchLruMap(todoLists, ctx.sessionId, items, sessionState.maxSessions);
        }
      }
      const list = todoLists.get(ctx.sessionId) ?? [];
      if (list.length > 0) {
        touchLruMap(todoLists, ctx.sessionId, list, sessionState.maxSessions);
      }
      const formatted = list.map((it) => `[${it.status === 'done' ? 'x' : it.status === 'in_progress' ? '~' : ' '}] ${it.id}: ${it.text}`).join('\n');
      return { ok: true, output: formatted || '(empty work plan)', summary: `${list.filter((it) => it.status === 'done').length} of ${list.length} done` };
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
      const artifactRel = join('.goodvibes-artifacts', safeName);
      if (input.action === 'read') {
        const inspected = inspectWorkspacePathNoSymlinks(ctx.workspaceRoot, artifactRel, {
          displayPath: safeName,
          requireExisting: true,
          maxBytes: MAX_TEXT_READ_BYTES,
          actionLabel: 'read',
        });
        if (!inspected.ok) {
          if (inspected.reason === 'missing') {
            return { ok: false, output: '', error: `Artifact not found: ${safeName}` };
          }
          if (inspected.reason === 'symlink') {
            return { ok: false, output: '', error: `Artifact "${safeName}" is a symbolic link; refusing to read.` };
          }
          if (inspected.reason === 'directory') {
            return { ok: false, output: '', error: `Artifact "${safeName}" is a directory, not a file.` };
          }
          if (inspected.reason === 'not-regular-file') {
            return { ok: false, output: '', error: `Artifact "${safeName}" is not a regular file.` };
          }
          return { ok: false, output: '', error: `Artifact "${safeName}" exceeds ${MAX_TEXT_READ_BYTES} byte read limit.` };
        }
        const artRead = readRegularFileNoFollowBounded(inspected.fullPath, MAX_TEXT_READ_BYTES, safeName, 'read');
        if (!artRead.ok) {
          return { ok: false, output: '', error: artRead.error };
        }
        return { ok: true, output: redactLocalText(artRead.bytes.toString('utf8'), ctx.secretValuesProvider?.()), summary: safeName };
      }
      try {
        resolveMultiWorkspaceTarget(ctx, artifactRel, { requireWritable: true, actionLabel: 'write' });
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
      const written = writeRegularFileSafely(ctx, artifactRel, input.content ?? '', {
        displayPath: safeName,
        actionLabel: 'overwrite',
      });
      if (!written.ok) {
        return { ok: false, output: '', error: written.error };
      }
      return { ok: true, output: `Saved artifact .goodvibes-artifacts/${safeName}`, summary: safeName };
    },
  };

  const bgExecTool: CoreToolDefinition<{
    action: 'start' | 'list' | 'output' | 'stop';
    command?: string | undefined;
    id?: string | undefined;
    requireSandbox?: boolean | undefined;
    isolateNetwork?: boolean | undefined;
  }> = {
    name: 'bg_exec',
    riskClass: 'exec',
    takesSecrets: COMMAND_TAKES_SECRETS,
    description: 'Start, list, read output of, or stop background workspace processes (dev servers, watchers, long builds).',
    inputSchema: z.object({
      action: z.enum(['start', 'list', 'output', 'stop']),
      command: z.string().optional().describe('Shell command when action="start"'),
      id: z.string().optional().describe('Background process ID for action="output" or "stop"'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
    }),
    describeActivity(input) {
      return {
        label: input.action === 'start' ? `Starting background: ${shortCommand(redactLocalText((input.command ?? '').replace(/\s+/g, ' ').trim()))}` : `Background process: ${input.action}`,
        ...(input.command ? { command: input.command } : {}),
      };
    },
    async execute(input, ctx) {
      if (input.action === 'list') {
        const owned = [...bgProcesses.values()].filter((p) => p.sessionId === ctx.sessionId);
        const lines = owned.map((p) => {
          const state = p.exitCode === null ? (p.stopping ? 'stopping' : 'running') : `exit ${p.exitCode}`;
          return `${p.id} [${state}] ${redactLocalText(p.command, ctx.secretValuesProvider?.())}`;
        });
        return { ok: true, output: lines.join('\n') || '(no background processes)', summary: `${lines.length} processes` };
      }
      if (input.action === 'output') {
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        const snapshot = redactLocalText(rec.getSnapshotOutput(), ctx.secretValuesProvider?.());
        return { ok: true, output: snapshot || '(no output yet)', summary: rec.exitCode === null ? (rec.stopping ? 'stopping' : 'running') : `exit ${rec.exitCode}` };
      }
      if (input.action === 'stop') {
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        if (rec.exitCode !== null) {
          bgProcesses.delete(rec.id);
          activeBgProcessesGlobal.delete(rec);
          return { ok: true, output: `Stopped background process ${rec.id}`, summary: rec.id };
        }
        // Kill the entire process group with SIGKILL escalation, and hold the concurrency slot until the child actually exits
        terminateBgProcess(rec);
        return { ok: true, output: `Stopping background process ${rec.id}`, summary: rec.id };
      }
      const cmd = input.command?.trim();
      if (!cmd) return { ok: false, output: '', error: 'command is required when action="start"' };
      assertNoUnconsumedSecretRefs(input, 'bg_exec tool input');
      const evictExitedForSession = (sessionId: string): void => {
        sessionState.evictExitedBgProcesses(sessionId);
      };
      evictExitedForSession(ctx.sessionId);
      const runningCount = [...bgProcesses.values()].filter((p) => p.sessionId === ctx.sessionId && p.exitCode === null).length;
      if (runningCount >= 8) {
        return { ok: false, output: '', error: 'Maximum concurrent background processes (8) reached for this session; stop one first.' };
      }
      const containment = resolveToolContainment(ctx, {
        requireSandbox: input.requireSandbox,
        isolateNetwork: input.isolateNetwork,
      });
      if (containment.blockedError) {
        return {
          ok: false,
          output: '',
          error: containment.blockedError,
          summary: 'containment unavailable',
        };
      }
      const wsRoots = resolveWorkspaceRoots(ctx);
      const safeWorkspaceRoot = assertSafeWorkspaceDir(ctx.workspaceRoot, 'workspace root');
      const safeCwd = assertWithinWorkspace(safeWorkspaceRoot, '.');
      const bgBinds = resolveContainedWorkspaceBinds(ctx, safeCwd, wsRoots);
      const id = `bg_${randomUUID().slice(0, 8)}`;
      const bgTmpDir = mkdtempSync(join(tmpdir(), 'gv-bg-'));
      let keepHostTmpDir = true;
      let release: (() => readonly string[]) | undefined;
      let wrapped: ReturnType<typeof wrapContainedCommand>;
      let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
      try {
        wrapped = wrapContainedCommand(resolveShellCommandArgv(cmd), {
          cwd: safeCwd,
          useBubblewrap: true,
          ...(bgBinds.extraRwBinds.length > 0 ? { extraRwBinds: bgBinds.extraRwBinds } : {}),
          ...(bgBinds.extraRoBinds.length > 0 ? { extraRoBinds: bgBinds.extraRoBinds } : {}),
          ...(bgBinds.readOnlyCwd ? { readOnlyCwd: true } : {}),
          ...(containment.requireBoundary ? { boundary: 'required' as const } : {}),
          ...(containment.isolateNetwork ? { isolateNetwork: true } : {}),
          privateTmpDir: bgTmpDir,
        });
        release = wrapped.release;
        // Under Linux bwrap, wrapContainedCommand mounts a fresh empty `--tmpfs /tmp` and does NOT
        // bind the host privateTmpDir; pointing TMPDIR at the unmounted host path fails with ENOENT.
        const effectiveTmpDir = wrapped.sandboxedWithBwrap ? '/tmp' : bgTmpDir;
        if (wrapped.sandboxedWithBwrap) {
          keepHostTmpDir = false;
          try { rmSync(bgTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        let spawnCmd: string[] = [...wrapped.cmd];
        if (!wrapped.sandboxedWithBwrap && process.platform !== 'win32') {
          const setsidBin = process.platform === 'linux' ? Bun.which('setsid') : null;
          if (setsidBin) {
            spawnCmd = [setsidBin, '-w', '--', ...wrapped.cmd];
          } else {
            // macOS / POSIX without bwrap or setsid: start a new session/process group so
            // negative-PID kill (-proc.pid) terminates the entire descendant process tree.
            const pythonBin = Bun.which('python3');
            const perlBin = !pythonBin ? Bun.which('perl') : null;
            if (pythonBin) {
              spawnCmd = [pythonBin, '-c', 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])', ...wrapped.cmd];
            } else if (perlBin) {
              spawnCmd = [perlBin, '-MPOSIX', '-e', 'POSIX::setsid(); exec(@ARGV) or die $!', '--', ...wrapped.cmd];
            }
          }
        }
        proc = Bun.spawn(spawnCmd, {
          cwd: safeCwd,
          env: buildSanitizedEnv(env, {
            TMPDIR: effectiveTmpDir,
            TEMP: effectiveTmpDir,
            TMP: effectiveTmpDir,
          }),
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
      } catch (err) {
        release?.();
        if (keepHostTmpDir) {
          try { rmSync(bgTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        if (err instanceof ContainmentUnavailableError) {
          return {
            ok: false,
            output: '',
            error: err.message,
            summary: 'containment unavailable',
          };
        }
        throw err;
      }
      if (keepHostTmpDir) {
        void proc.exited.finally(() => {
          try { rmSync(bgTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
        });
      }
      const streamAbort = new AbortController();
      const pemBeginRe = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
      const pemEndRe = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
      const getSecrets = (): readonly string[] | undefined => ctx.secretValuesProvider?.();
      const streamStates: Array<{ pending: string; inPem: boolean }> = [];
      const redactStreamLine = (line: string, st: { pending: string; inPem: boolean }): string => {
        if (st.inPem) {
          if (pemEndRe.test(line)) {
            st.inPem = false;
          }
          return '[REDACTED_PRIVATE_KEY]';
        }
        if (pemBeginRe.test(line)) {
          if (!pemEndRe.test(line)) {
            st.inPem = true;
          }
          return '[REDACTED_PRIVATE_KEY]';
        }
        return redactLocalText(line, getSecrets());
      };
      const appendRedacted = (chunkText: string): void => {
        rec.output = sliceUtf16SafeEnd(rec.output + chunkText, 64 * 1024);
      };
      const rec: BackgroundProcessRecord = {
        id,
        sessionId: ctx.sessionId,
        command: cmd,
        cwd: safeCwd,
        startedAt: Date.now(),
        proc,
        streamAbort,
        getSnapshotOutput: () => {
          let pendingPreview = '';
          for (const st of streamStates) {
            if (!st.pending) continue;
            pendingPreview += st.inPem || pemBeginRe.test(st.pending)
              ? '[REDACTED_PRIVATE_KEY]'
              : redactLocalText(st.pending, getSecrets());
          }
          return sliceUtf16SafeEnd(rec.output + pendingPreview, 64 * 1024);
        },
        output: '',
        exitCode: null,
        stopping: false,
      };
      bgProcesses.set(id, rec);
      activeBgProcessesGlobal.add(rec);
      const pump = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        const reader = stream.getReader();
        const dec = new TextDecoder();
        const st = { pending: '', inPem: false };
        streamStates.push(st);
        const flushText = (decoded: string, isFinal: boolean): void => {
          if (decoded) st.pending += decoded;
          let nlIdx = st.pending.indexOf('\n');
          while (nlIdx >= 0) {
            const line = st.pending.slice(0, nlIdx);
            st.pending = st.pending.slice(nlIdx + 1);
            appendRedacted(`${redactStreamLine(line, st)}\n`);
            nlIdx = st.pending.indexOf('\n');
          }
          if (isFinal && st.pending.length > 0) {
            const tail = st.pending;
            st.pending = '';
            appendRedacted(redactStreamLine(tail, st));
          } else if (st.pending.length > 8192) {
            const chunk = st.pending;
            st.pending = '';
            appendRedacted(redactStreamLine(chunk, st));
          }
        };
        const onAbort = (): void => {
          void reader.cancel().catch(() => {});
        };
        if (streamAbort.signal.aborted) {
          onAbort();
          reader.releaseLock();
          return;
        }
        streamAbort.signal.addEventListener('abort', onAbort, { once: true });
        try {
          while (!streamAbort.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value) {
              flushText(dec.decode(value, { stream: true }), false);
            }
          }
          flushText(dec.decode(), true);
        } catch { /* ignore */ } finally {
          streamAbort.signal.removeEventListener('abort', onAbort);
          reader.releaseLock();
        }
      };
      const drainPromise = Promise.allSettled([pump(proc.stdout), pump(proc.stderr)]);
      void proc.exited.then(async (code) => {
        if (rec.killTimer) {
          clearTimeout(rec.killTimer);
          rec.killTimer = undefined;
        }
        // Bound post-exit stdio drain so detached grandchildren holding inherited stdout/stderr
        // open cannot hang drainPromise indefinitely and permanently leak the process slot.
        const drainGraceTimer = setTimeout(() => {
          streamAbort.abort();
        }, 250);
        unrefTimer(drainGraceTimer);
        const newFileNotes = release?.() ?? [];
        try {
          await drainPromise;
        } finally {
          clearTimeout(drainGraceTimer);
        }
        if (newFileNotes.length > 0) appendRedacted(`${newFileNotes.join('\n')}\n`);
        rec.exitCode = code;
        activeBgProcessesGlobal.delete(rec);
        if (rec.stopping) {
          bgProcesses.delete(rec.id);
        } else {
          evictExitedForSession(ctx.sessionId);
        }
      });
      const bgWarning =
        wrapped.containmentWarning?.trim()
        || (!wrapped.sandboxedWithBwrap && wrapped.sandboxBackend === 'none'
          ? 'OS containment is unavailable on this host (no bwrap, Seatbelt, or Landlock backend); background process is running unconfined on the host with a sanitized environment.'
          : undefined);
      const safeBgWarning = bgWarning ? redactLocalText(bgWarning, ctx.secretValuesProvider?.()) : undefined;
      return {
        ok: true,
        output: safeBgWarning
          ? `[warning: unconfined host] ${safeBgWarning}\nStarted background process ${id} (${wrapped.sandboxBackend})`
          : `Started background process ${id} (${wrapped.sandboxBackend})`,
        summary: safeBgWarning ? `${id} (unconfined host)` : id,
      };
    },
  };

  const delegateTool: CoreToolDefinition<{
    title: string;
    prompt: string;
    driverId?: string | undefined;
    model?: string | undefined;
    targetNodeId?: string | undefined;
    requiredCapabilities?: readonly string[] | undefined;
    fallbackLocal?: boolean | undefined;
  }> = {
    name: 'delegate',
    riskClass: 'exec',
    description: 'Spawn an isolated child subagent session in the Fleet tree to run a parallel or specialized task (with optional remote cluster placement).',
    inputSchema: z.object({
      title: z.string().trim().min(1).max(120).describe('Short descriptive role or task title for the subagent'),
      prompt: z.string().trim().min(1).describe('Full instructions for the child subagent'),
      driverId: z.string().optional().describe('Optional driver override (native, claude-code, codex, opencode, muse, acp)'),
      model: z.string().optional().describe('Optional model override for the child subagent'),
      targetNodeId: z.string().trim().min(1).max(128).optional().describe('Optional target cluster node ID for remote execution'),
      requiredCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional().describe('Optional required cluster worker capabilities'),
      fallbackLocal: z.boolean().optional().describe('Whether to fall back to local execution when no matching remote node is available'),
    }),
    describeActivity(input) {
      return {
        label: `Delegating subagent: ${redactLocalText(input.title).slice(0, 64)}`,
        detail: input.targetNodeId ? `${input.driverId ?? 'native'} @ ${input.targetNodeId}` : (input.driverId ?? 'native'),
      };
    },
    async execute(input, ctx) {
      if (!options?.onDelegate) {
        return { ok: false, output: '', error: 'Subagent delegation is not wired in this runtime.' };
      }
      const trimmedCaps = (input.requiredCapabilities ?? []).map((c) => c.trim()).filter((c) => c.length > 0);
      const hasPlacement =
        input.targetNodeId !== undefined
        || trimmedCaps.length > 0
        || input.fallbackLocal !== undefined;
      const placement: DelegateToolPlacement | undefined = hasPlacement
        ? {
            ...(input.targetNodeId ? { nodeId: input.targetNodeId } : {}),
            ...(trimmedCaps.length > 0 ? { requiredCapabilities: trimmedCaps } : {}),
            ...(input.fallbackLocal !== undefined ? { fallbackLocal: input.fallbackLocal } : {}),
          }
        : undefined;
      const res = await options.onDelegate({
        parentSessionId: ctx.sessionId,
        title: input.title,
        prompt: input.prompt,
        ...(input.driverId ? { driverId: input.driverId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.targetNodeId ? { targetNodeId: input.targetNodeId } : {}),
        ...(placement ? { placement } : {}),
      });
      const secretVals = ctx.secretValuesProvider?.();
      const wtParts: string[] = [];
      if (res.hostNodeId) wtParts.push(`node=${redactLocalText(res.hostNodeId, secretVals)}`);
      if (res.worktreePath) wtParts.push(`worktree=${redactLocalText(res.worktreePath, secretVals)}`);
      if (res.branchName) wtParts.push(`branch=${redactLocalText(res.branchName, secretVals)}`);
      const wtSuffix = wtParts.length > 0 ? ` [${wtParts.join(', ')}]` : '';
      return {
        ok: true,
        output: `Spawned child session ${res.sessionId} (${res.status})${wtSuffix}${res.summary ? `: ${redactLocalText(res.summary, secretVals)}` : ''}`,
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
      const secretVals = ctx.secretValuesProvider?.();
      const safeContent = redactLocalText(res.content || '(empty subagent output)', secretVals);
      const wtParts: string[] = [];
      if (res.worktreePath) wtParts.push(`worktree=${redactLocalText(res.worktreePath, secretVals)}`);
      if (res.branchName) wtParts.push(`branch=${redactLocalText(res.branchName, secretVals)}`);
      const wtMeta = wtParts.length > 0 ? ` ${wtParts.join(' ')}` : '';
      return {
        ok: res.status !== 'failed' && res.status !== 'timeout',
        output: `[subagent ${res.sessionId} status=${res.status}${wtMeta}]\n${safeContent}`,
        summary: `${res.status} (${safeContent.length} chars)`,
        ...(res.status === 'failed' || res.status === 'timeout' ? { error: `Subagent ${res.status}` } : {}),
      };
    },
  };

  const coreTools: CoreToolDefinition[] = [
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
    createReplTool(sessionState.replHistory),
    delegateTool as CoreToolDefinition,
    delegateWaitTool as CoreToolDefinition,
  ];
  if (options?.secretRefStore) {
    coreTools.push(createRequestUserSecretTool(options.secretRefStore) as CoreToolDefinition);
  }
  return coreTools;
}

export class ToolRegistry {
  private readonly tools = new Map<string, CoreToolDefinition>();
  /** The secrets the person typed for the agent. Every tool gets the ones its call names here, whoever runs it. */
  typedSecrets: OneUseSecretRefStore | undefined;

  /** Gives back the tool as it is kept, which is what `get` finds. */
  register(tool: CoreToolDefinition): CoreToolDefinition {
    const kept: CoreToolDefinition = {
      ...tool,
      execute: async (input, ctx) => {
        if (!this.typedSecrets) return tool.execute(input, ctx);
        const filled = fillTypedSecrets(tool, input, this.typedSecrets, ctx.sessionId);
        return filled.ok ? tool.execute(filled.input, ctx) : { ok: false, output: '', error: filled.error };
      },
    };
    this.tools.set(tool.name, kept);
    return kept;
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
      takesSecrets: reg.takesSecrets,
      describeActivity: (input) => ({
        label: reg.activityLabel ? redactLocalText(reg.activityLabel(input)) : `Running ${reg.name}`,
      }),
      execute: async (input, ctx) => {
        const modCtx: {
          readonly cwd: string;
          readonly workspaceRoot: string;
          readonly sessionId: string;
          readonly signal: AbortSignal;
        } = {
          cwd: ctx.workspaceRoot,
          workspaceRoot: ctx.workspaceRoot,
          sessionId: ctx.sessionId,
          signal: ctx.signal,
        };
        const res = await reg.execute(input, modCtx);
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

  /** List only tools safe for direct LLM provider tool declarations (excluding `exposure: 'codemode'`). */
  listDirectTools(): CoreToolDefinition[] {
    return [...this.tools.values()].filter((t) => t.exposure !== 'codemode');
  }

  /** Run 2-phase argument auto-repair + unknown-parameter typo hints against a registered tool's schema. */
  async prepareArguments(
    name: string,
    rawArgs: Record<string, unknown>,
    options?: {
      readonly judgmentPort?: JudgmentPort | undefined;
      readonly secretValues?: readonly string[] | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<AutoRepairResult> {
    const tool = this.tools.get(name);
    if (!tool) return { args: rawArgs, repairs: [], warnings: [], unknownParamHints: [] };
    return repairToolCall(name, rawArgs, getToolJsonSchema(tool), options);
  }
}

export function getToolJsonSchema(tool: CoreToolDefinition): JsonSchemaObject {
  return tool.rawJsonSchema ?? zodToJsonSchema(tool.inputSchema);
}
