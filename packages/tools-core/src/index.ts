import { closeSync, existsSync, fstatSync, lstatSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ModuleToolRegistration, RiskClass, ToolOutput } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { parseJsonExactly } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeWorkspaceDir,
  assertWithinAnyWorkspace,
  assertWithinWorkspace,
  buildSanitizedEnv,
  carryOverNewFiles,
  compileSafeRegex,
  ContainmentUnavailableError,
  detectBubblewrapPath,
  endCommand,
  fetchSafePublicText,
  hasOsContainmentBackend,
  isPathAtOrInside,
  JoinedOutput,
  listenForPushes,
  openFolder,
  openInPlace,
  openOrMakeFolder,
  OUT_OF_MEMORY,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  readPieces,
  removeIfUnfinished,
  resolveSafePublicDestination,
  resolveSafeServiceDestination, resolveShellCommandArgv,
  runContained,
  sessionFolder,
  startExpendable,
  startIn,
  temporaryPath,
  thoseInPlace,
  TO_READ,
  watchMemory,
  wrapContainedCommand,
  writeWholeIn,
  type DnsLookupFn,
  type GitPush,
  type HeldFolder,
  type ResolvedDestination,
  type SafeRegex,
} from '@goodvibes/sandbox';
import { zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
import { computeSingleEdit, resolveEditText, type EditHints, type EditMatchMode, type EditOccurrence } from './edit-match.ts';
import { repairToolCall, type AutoRepairResult } from './auto-repair.ts';
import { inspectWorkspacePath, placeBehindLinks } from './behind-links.ts';
import { formatExecResult, type ExecVerbosity } from './exec-format.ts';
import { createReplTool, ReplHistoryStore } from './repl/index.ts';
import {
  isSensitiveWorkspaceFilePath,
  SENSITIVE_RIPGREP_EXCLUDE_GLOBS,
} from './sensitive-files.ts';
import {
  escapesWorkspaceRelative,
  inspectMultiWorkspacePathNoSymlinks,
  inspectWorkspacePathNoSymlinks,
  resolveContainedWorkspaceBinds,
  resolveMultiWorkspaceTarget,
  resolveWorkspaceRoots,
  type MultiWorkspaceContextLike,
  type PlaceOfFile,
  type WorkspacePathInspection,
} from './multi-workspace.ts';
import { diffOutput, diffText, firstChars, unrefTimer } from '@goodvibes/contracts';
import { canOpenFolder, isNoAccessError, scanReadableFiles, unreadableInRipgrepMessages, unreadableNote } from './file-search.ts';
import { decodeFileText, encodeFileText, encodingName, readableFileText, shownFileText, textToShow, type FileEncoding } from './file-text.ts';
import { largeFile, type LargeFilePlace } from './large-files.ts';
import { answerForModel } from './long-answer.ts';
import { writeNewFile } from './new-file.ts';
import { inspectSessionFile } from './session-files.ts';
import { HEAD_BYTES, MAX_TEXT_READ_BYTES, showFile, wholeSize } from './shown-file.ts';
import { fromColumn, linesOfText, rangeOf, showFolder, type ReadInput } from './text-lines.ts';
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
export { isSensitiveWorkspaceFilePath } from './sensitive-files.ts';
export { imagesOfCall, mcpFiles, toolAttachments, withFileIds } from './tool-files.ts';
export * from './pdf-pages.ts';
export { beginningOfFile, readTextPart, type TextPart } from './large-files.ts';
export { inspectWorkspacePath, realPathOf, shownPlace, whyNotBehindLinks, type BehindLinks } from './behind-links.ts';
export { NO_TEMPORARY_FILE } from './session-files.ts';
export { HEAD_BYTES, showFile, wholeSize } from './shown-file.ts';
export { fromColumn, MAX_READ_OUTPUT_CHARS, rangeOf, showFolder, type ReadInput, type SomeLines } from './text-lines.ts';

export { jsonSchemaToGeminiSchema, zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
export * from './batteries.ts';
export * from './edit-match.ts';
export * from './auto-repair.ts';
export * from './tool-input.ts';
export * from './tool-names.ts';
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
export * from './secret-ref-store.ts';
export { paceProgress } from './mcp/progress.ts';
export * from './mcp/protocol.ts';
export * from './mcp/oauth-discovery.ts';
export * from './mcp/elicitation.ts';
export * from './mcp/tool-pinning.ts';
export * from './quickjs-module.ts';
export * from './plugins/trust.ts';
export * from './plugins/bundles.ts';
export { removePluginFolders } from './plugins/plugin-folders.ts';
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
  extractMcpToolUiResourceUri,
  isMcpInputSchemaDeclarable,
  MAX_MCP_RESOURCE_BYTES,
  MAX_POST_SSE_RESUME_ATTEMPTS,
  McpHttpClient,
  McpHttpRedirectError,
  McpHttpSseClient,
  McpStdioPluginClient,
  McpToolsChangedError,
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

/** What a model gets to see of the output of one command, more of it from the beginning than from the end. */
export const MAX_EXEC_OUTPUT_BYTES = 32 * 1024;
/** What `exec` takes in a session on another machine, where a command runs until it ends. */
export const remoteExecInput = z.object({
  command: z.string().min(1).describe('Shell command to execute'),
  cwd: z.string().optional().describe('Optional working directory inside the workspace'),
  timeoutMs: z.number().int().positive().optional().describe('Ends the command after this many milliseconds. Without it the command runs until it is done.'),
});
const MAX_BACKGROUND_OUTPUT_BYTES = 64 * 1024;
const MAX_GREP_LINE_CHARS = 500;
const WEB_SEARCH_TIMEOUT_MS = 20_000;

export interface ReadImage {
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly path?: string | undefined;
  /** The attachment of the reply it is kept as. */
  readonly fileId?: string | undefined;
  /** Of a PDF only these pages, from 1 on. */
  readonly pages?: { readonly first: number; readonly last?: number | undefined } | undefined;
  /** How many pages the whole PDF has, when `dataBase64` holds only `pages` of it. */
  readonly partOf?: number | undefined;
}

/**
 * A file of the conversation: its bytes, with its text when that is not what they are; or, when it can be large, where it
 * is, and where a command finds it.
 */
export type AttachedFile = { readonly bytes: Buffer; readonly text?: string | undefined } | LargeFilePlace;

/** What the path of a file begins with that is attached to the conversation: "attachment:<id>/<name>". */
export const ATTACHMENT_PATH = 'attachment:';

const attachedName = (path: string): string => path.slice(ATTACHMENT_PATH.length).replace(/^[^/]*\/(?=.)/, '');

/** A picture or another file a tool gave, for the conversation. */
export interface ToolFile {
  readonly name: string;
  readonly mimeType: string;
  readonly dataBase64: string;
}

/** What a call does, in the words the user is asked with, and to what. */
export interface FoundTarget {
  readonly label: string;
  readonly targetPaths: readonly string[];
  readonly placesThere?: ReadonlyMap<string, string> | undefined;
}

export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** Set for a tool that a script calls: the script gets the text, its caller the pictures and files. */
  readonly passFiles?: ((given: Pick<ToolRunOutput, 'images' | 'files'>) => void) | undefined;
  /** Gets the answer of an MCP tool as its server gave it, for the page of that tool. */
  readonly passMcpResult?: ((result: unknown) => void) | undefined;
  /** Shows at the call, in one line, how far the tool is, and since when, where the time matters; empty text takes it away. */
  readonly onProgress?: ((said: string, since?: number) => void) | undefined;
  /** What the call was judged for. `again` has it judged once more when it turns out to act on something else. */
  readonly judged?: {
    readonly targetPaths: readonly string[];
    readonly again: (found: FoundTarget) => Promise<{ readonly allowed: boolean; readonly reason?: string | undefined }>;
  } | undefined;
  /** Optional attached workspace roots permitted for multi-repo sessions. */
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  /** Optional read-only workspace roots that may be read/searched but NEVER written. */
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  /** When true (e.g. plan mode or non-owner turn), all workspace roots including `cwd` are treated as read-only. */
  readonly isReadOnlySession?: boolean | undefined;
  readonly workingCopiesDir?: string | undefined;
  readonly signal: AbortSignal;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  /** Require OS sandbox containment fail-closed (e.g. from ManagedPolicy `requireOsContainment`). */
  readonly requireOsContainment?: boolean | undefined;
  /** The user has switched the OS sandbox off. What has to run in it still does. */
  readonly isSandboxOff?: boolean | undefined;
  /** Network isolation directive propagated from PolicyDecision / session policy (`true` = disable network, `false` = explicitly permitted). */
  readonly isolateNetwork?: boolean | undefined;
  /** Optional OS containment backend availability probe override for deterministic unit tests. */
  readonly hasOsContainment?: (() => boolean) | undefined;
}

export interface ToolContainmentResolution {
  readonly requireBoundary: boolean;
  readonly isolateNetwork: boolean;
  readonly hasOsContainment: boolean;
  /** False only when the user has switched the sandbox off and nothing else asks for it. */
  readonly useSandbox: boolean;
  readonly blockedError?: string | undefined;
}

/**
 * Resolve fail-closed OS containment and network isolation requirements uniformly across
 * `exec`, `bg_exec`, and `repl`.
 */
export function resolveToolContainment(
  ctx: Pick<ToolExecutionContext, 'requireOsContainment' | 'isSandboxOff' | 'isolateNetwork' | 'hasOsContainment' | 'isReadOnlySession' | 'readOnlyWorkspaceRoots'>,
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
  // Only the sandbox keeps a command from writing where the session may only read.
  const isPartReadOnly = ctx.isReadOnlySession === true || (ctx.readOnlyWorkspaceRoots?.length ?? 0) > 0;
  const useSandbox = ctx.isSandboxOff !== true || needsOsContainment || isPartReadOnly;
  if (needsOsContainment && !hasOsContainment) {
    const blockedError = isolateNetwork
      ? 'Refused to execute with isolateNetwork=true because no OS sandbox backend (bwrap, seatbelt, or Landlock) is available.'
      : 'Refused to execute because OS sandbox containment (bwrap, seatbelt, or Landlock) is required but unavailable on this host.';
    return { requireBoundary, isolateNetwork, hasOsContainment, useSandbox, blockedError };
  }
  return { requireBoundary, isolateNetwork, hasOsContainment, useSandbox };
}

export interface ToolRunOutput {
  readonly ok: boolean;
  readonly output: string;
  /** Pictures and PDFs the model looks at. */
  readonly images?: readonly ReadImage[] | undefined;
  /** What is kept in the conversation beside the text. */
  readonly files?: readonly ToolFile[] | undefined;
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
  /** `true` for one that only the pages of its server call: no session gets it. */
  readonly isForPagesOnly?: boolean | undefined;
  /** The folder of the only project whose sessions get this tool; without it every session does. */
  readonly project?: string | undefined;
  /** A tool of a module that puts a file into the project, under the name its input has in `path`. */
  readonly writesPath?: boolean | undefined;
  /** Why a session doesn't get the tool, or with an input why not this call. */
  readonly whyWithheld?: ((sessionId: string, input?: unknown) => string | undefined) | undefined;
  /** Finds out what only another computer knows, so that the call is described and judged by it. The call does without when it fails. */
  readonly beforeJudging?: ((input: unknown, signal: AbortSignal | undefined) => Promise<void>) | undefined;
  /**
   * Human-readable activity label shown live in WebUI/Desktop/CLI.
   * `placesThere`: which of the paths, and of the folders above them, stand for another place on another computer.
   */
  describeActivity(input: TInput, context?: ToolActivityContext): {
    readonly label: string;
    readonly detail?: string | undefined;
    readonly command?: string | undefined;
    readonly targetPaths?: readonly string[] | undefined;
    readonly placesThere?: ReadonlyMap<string, string> | undefined;
  };
  execute(input: TInput, ctx: ToolExecutionContext): Promise<ToolRunOutput>;
}

export interface ToolActivityContext {
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  /** Where a path leads that goes through a link on another computer, as far as that is known. */
  readonly placeOf?: ((path: string) => string | undefined) | undefined;
}

/** A call that changes a file. When its path goes through a link, the user is asked about the file that is really changed. */
function describeChange(path: string, context: ToolActivityContext | undefined, label: (name: string) => string): ReturnType<CoreToolDefinition['describeActivity']> {
  const { workspaceRoot, placeOf } = context ?? {};
  const place = placeOf ? placeOf(path) : workspaceRoot === undefined ? undefined : placeBehindLinks({ ...context, workspaceRoot }, path);
  return { label: label(place === undefined ? path : `${path}, which is ${place}`), detail: place ?? path, targetPaths: [path] };
}

/** What changed in a file. */
function shownChange(path: string, before: string, after: string): ToolOutput | undefined {
  return diffOutput([{ path, hunks: diffText(before, after, 1, shownFileText) }]);
}

/** A wide window has room for this much of a command beside what came of it. */
const MAX_LABEL_COMMAND_CHARS = 160;

const shortCommand = (command: string): string =>
  (command.length <= MAX_LABEL_COMMAND_CHARS ? command : `${firstChars(command, MAX_LABEL_COMMAND_CHARS - 1)}…`);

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
  readonly output: JoinedOutput;
  exitCode: number | null;
  stopping: boolean;
  readonly sandboxedWithBwrap: boolean;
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
  readonly replHistory: ReplHistoryStore;
  readonly maxSessions: number;
  readonly maxExitedBgGlobal: number;
  /** The folder a session's commands have as `/tmp`. */
  readonly folderOf: (sessionId: string) => string | undefined;

  constructor(options?: {
    readonly maxSessions?: number | undefined;
    readonly maxExitedBgGlobal?: number | undefined;
    readonly folderOf?: ((sessionId: string) => string | undefined) | undefined;
  }) {
    this.folderOf = options?.folderOf ?? ((sessionId) => sessionFolder(sessionId));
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

function terminateBgProcess(rec: BackgroundProcessRecord): void {
  if (rec.stopping) return;
  rec.stopping = true;
  endCommand(rec.proc, { sandboxedWithBwrap: rec.sandboxedWithBwrap, onForced: () => rec.streamAbort.abort() });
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

export interface EndedCommand {
  readonly sessionId: string;
  /** As the shell got it. None for code of another language. */
  readonly text?: string | undefined;
  readonly folder: string;
  readonly startedAt: number;
  readonly isDone: boolean;
  /** The agent went on meanwhile. */
  readonly isBackground?: boolean | undefined;
  /** What every Git of it has pushed. Undefined when that can't be told, see `listenForPushes`. */
  readonly pushes?: readonly GitPush[] | undefined;
}

export function createBuiltinCoreTools(options?: {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly runContainedImpl?: typeof runContained | undefined;
  readonly onDelegate?: ((req: DelegateToolRequest) => Promise<DelegateToolResponse>) | undefined;
  readonly onDelegateWait?: ((req: DelegateWaitRequest) => Promise<DelegateWaitResponse>) | undefined;
  readonly readAttachment?: ((sessionId: string, idAndName: string) => Promise<AttachedFile | undefined>) | undefined;
  readonly sessionState?: CoreToolSessionState | undefined;
  readonly secretRefStore?: OneUseSecretRefStore | undefined;
  /** Whether somebody wants to hear of a command that starts now, once it has ended. */
  readonly whoWatches?: (() => ((command: EndedCommand) => void) | undefined) | undefined;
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

  const throughLink = (label: string, action: string): string => `"${label}" traverses or targets a symbolic link; refusing to ${action} through symlinks.`;

  /** Without the call to the system and the path it was made with. */
  const notOpened = (label: string, err: unknown): string => `Unable to open "${label}": ${err instanceof Error ? err.message.replace(/, \w+ '[^]*'$/, '') : String(err)}`;

  /** `at` is where the file was found. A command can have put a link there since, or a folder on the way. */
  const readRegularFileNoFollowBounded = (
    at: PlaceOfFile,
    maxBytes: number,
    label: string,
    actionLabel = 'read',
  ): BoundedNoFollowReadResult => {
    let fd: number;
    try {
      fd = openInPlace(at.fullPath, at.realPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { ok: false, reason: 'missing', error: `File not found: "${label}". Use \`glob\` to locate the exact path in the workspace.` };
      }
      if (code === 'ELOOP') {
        return { ok: false, reason: 'symlink', error: throughLink(label, actionLabel) };
      }
      if (code === 'EISDIR') {
        return { ok: false, reason: 'directory', error: `"${label}" is a directory, not a file.` };
      }
      return { ok: false, reason: 'io', error: notOpened(label, err) };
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

  /** What has become of a file in this folder since it was read, unless it is still the same. */
  const changeSince = (expected: FileIdentity, folder: HeldFolder, name: string, label: string): string | undefined => {
    let fd: number;
    try {
      fd = folder.open(name, TO_READ);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') {
        return `"${label}" was replaced with a symbolic link during edit; aborting write.`;
      }
      return `"${label}" became inaccessible during edit: ${err instanceof Error ? err.message : String(err)}`;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return `"${label}" is no longer a regular file; aborting write.`;
      return sameFileIdentity(fileIdentityFromStat(st), expected) ? undefined : `"${label}" changed concurrently on disk during edit; re-read and retry.`;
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
    const target = inspectMultiWorkspacePathNoSymlinks(wsCtx, rawPath, {
      displayPath: label,
      actionLabel,
      requireWritable: true,
    });
    if (!target.ok) {
      return { ok: false, error: target.error };
    }
    const mode = opts?.existingMode && opts.existingMode > 0
      ? opts.existingMode
      : (target.stat ? ((Number(target.stat.mode) & 0o777) || 0o644) : 0o644);
    let folder: HeldFolder;
    try {
      folder = openOrMakeFolder(dirname(target.fullPath), dirname(target.realPath));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') return { ok: false, error: throughLink(label, actionLabel) };
      throw err;
    }
    try {
      const name = basename(target.realPath);
      const change = opts?.expectedIdentity && changeSince(opts.expectedIdentity, folder, name, label);
      if (change !== undefined) return { ok: false, error: change };
      writeWholeIn(folder, name, encoded.bytes, mode);
      return { ok: true, fullPath: target.fullPath, bytes: encoded.bytes };
    } finally {
      folder.close();
    }
  };

  /** What `read` gives of a file it has opened. */
  const readBytes = (input: ReadInput, bytes: Buffer, signal: AbortSignal, extracted?: string): Promise<ToolRunOutput> => showFile(input, {
    head: bytes.subarray(0, HEAD_BYTES),
    sizeBytes: bytes.byteLength,
    fitsWhole: true,
    whole: async () => bytes,
    lines: async () => {
      const text = extracted ?? textToShow(bytes);
      return text === undefined ? undefined : linesOfText(text, rangeOf(input));
    },
  }, signal);

  /** What is in a folder, sorted, by its real path. The names of folders end with a slash. */
  const namesInFolder = async (realPath: string): Promise<string[]> => {
    const folder = openFolder(realPath);
    try {
      return (await folder.entries()).filter((entry) => !removeIfUnfinished(join(realPath, entry.name)))
        .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).sort();
    } finally {
      folder.close();
    }
  };

  /**
   * A file or folder a path of the workspace leads to, or one the session's commands made in their temporary folder.
   * `folder`: the real path of a folder.
   */
  const inspectReadPath = (ctx: ToolExecutionContext, path: string): ReturnType<typeof inspectWorkspacePath> => {
    const folder = sessionState.folderOf(ctx.sessionId);
    if (folder) {
      const tmp = join(folder, 'tmp');
      const isInWorkspace = resolveWorkspaceRoots(ctx).allRoots.some((root) => isPathAtOrInside(path, root));
      const isTmpItsOwn = !isInWorkspace && path.startsWith('/tmp/') && resolveToolContainment(ctx).useSandbox && detectBubblewrapPath() !== null;
      const name = [tmp, temporaryPath(folder), '$TMPDIR', '${TMPDIR}', ...(isTmpItsOwn ? ['/tmp'] : [])].find((one) => path.startsWith(`${one}/`));
      if (name !== undefined) {
        const below = path.slice(name.length + 1);
        const found = inspectSessionFile(tmp, below, path);
        return found.ok || found.reason !== 'directory' ? found : { ...found, folder: join(realpathSync(tmp), below) };
      }
    }
    return inspectWorkspacePath(ctx, path, { requireExisting: true, actionLabel: 'read' });
  };

  const readTool: CoreToolDefinition<ReadInput> = {
    name: 'read',
    riskClass: 'read',
    description: 'Read a text file (with optional 1-based line range), the text of a Word, Excel or PowerPoint file (docx/xlsx/pptx), an image (png/jpg/webp/gif/bmp/tiff/heic/avif/ico), or a PDF (with optional range of pages) inside the workspace, or list the entries of a folder.',
    inputSchema: z.object({
      path: z.string().min(1).describe(`Workspace-relative or workspace-contained file path, one in the temporary folder of your commands as they name it, or "${ATTACHMENT_PATH}<id>/<name>" as a message of this conversation names it`),
      startLine: z.number().int().positive().optional().describe('1-based starting line number, or entry of a folder'),
      startColumn: z.number().int().positive().optional().describe('1-based character of that line to start from, for the rest of a very long line'),
      endLine: z.number().int().positive().optional().describe('1-based inclusive ending line number'),
      pages: z.string().optional().describe('Pages of a PDF, e.g. "12" or "12-30"; all of it without them'),
    }),
    describeActivity(input) {
      const range = input.startLine ? `:${input.startLine}${input.endLine ? `-${input.endLine}` : ''}` : '';
      const pages = input.pages === undefined ? '' : `, ${/^\s*\d+\s*$/.test(input.pages) ? 'page' : 'pages'} ${input.pages.trim()}`;
      const isAttached = input.path.startsWith(ATTACHMENT_PATH);
      const name = `${isAttached ? attachedName(input.path) : input.path}${range}${pages}`;
      return { label: `Reading ${name}`, detail: name, targetPaths: isAttached ? [] : [input.path] };
    },
    async execute(input, ctx) {
      if (input.path.startsWith(ATTACHMENT_PATH)) {
        const file = await options?.readAttachment?.(ctx.sessionId, input.path.slice(ATTACHMENT_PATH.length));
        if (!file) return { ok: false, output: '', error: `Nothing with the path "${input.path}" is attached to this conversation.` };
        return 'file' in file
          ? showFile(input, largeFile(file, rangeOf(input), ctx.signal), ctx.signal)
          : readBytes(input, file.bytes, ctx.signal, file.text);
      }
      let inspected: ReturnType<typeof inspectReadPath>;
      try {
        inspected = inspectReadPath(ctx, input.path);
        if (!inspected.ok && inspected.reason === 'directory' && inspected.folder !== undefined) {
          const entries = await namesInFolder(inspected.folder);
          const { start, column, end } = rangeOf(input);
          return showFolder(input, { lines: fromColumn(entries.slice(start - 1, end), column), total: entries.length });
        }
      } catch (err) {
        if (!isNoAccessError(err)) throw err;
        return { ok: false, output: '', error: notOpened(input.path, err) };
      }
      if (!inspected.ok) return { ok: false, output: '', error: inspected.error };
      const textRead = readRegularFileNoFollowBounded(inspected, wholeSize(input.path), input.path, 'read');
      if (textRead.ok) return readBytes(input, textRead.bytes, ctx.signal);
      return textRead.reason === 'too-large'
        ? showFile(input, largeFile({ file: inspected.realPath }, rangeOf(input), ctx.signal), ctx.signal)
        : { ok: false, output: '', error: textRead.error };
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
    describeActivity: (input, actCtx) => describeChange(input.path, actCtx, (name) => `Writing ${name}`),
    async execute(input, ctx) {
      const inspected = inspectWorkspacePath(ctx, input.path, {
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'write',
        requireWritable: true,
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      let existingPrev: Buffer | null = null;
      let existingText = '';
      let encoding: FileEncoding = 'utf8';
      let existingMode: number | undefined;
      if (inspected.stat) {
        const prevRead = readRegularFileNoFollowBounded(inspected, MAX_TEXT_READ_BYTES, input.path, 'write');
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
      const written = writeRegularFileSafely(ctx, inspected.fullPath, input.content, {
        displayPath: input.path,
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
        shown: shownChange(input.path, existingText, input.content),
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
    describeActivity: (input, actCtx) =>
      describeChange(input.path, actCtx, (name) => `Editing ${name}${input.cellIndex !== undefined ? ` [cell ${input.cellIndex}]` : ''}`),
    async execute(input, ctx) {
      const inspected = inspectWorkspacePath(ctx, input.path, {
        requireExisting: true,
        requireWritable: true,
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'edit',
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const origRead = readRegularFileNoFollowBounded(inspected, MAX_TEXT_READ_BYTES, input.path, 'edit');
      if (!origRead.ok) {
        return { ok: false, output: '', error: origRead.error };
      }
      const { text: original, encoding } = decodeFileText(origRead.bytes);
      const originalIdentity = origRead.identity;
      if (inspected.fullPath.toLowerCase().endsWith('.ipynb')) {
        let parsedNotebook: { cells?: Array<{ source?: string | string[] }> } | undefined;
        try {
          const parsed = parseJsonExactly(original);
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
          const replaceSelectedPositions = (src: string, positions: readonly number[], needleLen: number, repl: string): string => {
            let out = src;
            for (let i = positions.length - 1; i >= 0; i -= 1) {
              const pos = positions[i]!;
              out = `${out.slice(0, pos)}${repl}${out.slice(pos + needleLen)}`;
            }
            return out;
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
            let nextSrc = replacementText;
            if (hasTarget) {
              const cellText = sourceOf(cell);
              const positions = findAllPositions(cellText, resolvedTexts.find);
              if (positions.length === 0) return { ok: false, output: '', error: `Target not found in notebook cell ${input.cellIndex}` };
              const picked = pickOccurrenceIndices(positions.length);
              if (!picked.ok) return { ok: false, output: '', error: picked.error };
              const selectedPos = picked.indices.map((i) => positions[i]!);
              nextSrc = replaceSelectedPositions(cellText, selectedPos, resolvedTexts.find.length, replacementText);
            }
            cell.source = nextSrc.split(/(?<=\n)/);
            const nextNotebook = `${JSON.stringify(nb, null, 1)}\n`;
            const written = writeRegularFileSafely(ctx, inspected.fullPath, nextNotebook, {
              displayPath: input.path,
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
              shown: shownChange(input.path, original, nextNotebook),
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
          for (let idx = 0; idx < nbCells.length; idx += 1) {
            for (const pos of findAllPositions(sourceOf(nbCells[idx]!), nbFind)) {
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
            const cell = nbCells[cellIdx]!;
            cell.source = replaceSelectedPositions(sourceOf(cell), positions, nbFind.length, nbReplace).split(/(?<=\n)/);
          }
          const nextNotebook = `${JSON.stringify(nb, null, 1)}\n`;
          const written = writeRegularFileSafely(ctx, inspected.fullPath, nextNotebook, {
            displayPath: input.path,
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
            shown: shownChange(input.path, original, nextNotebook),
          };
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
        {
          judgmentPort: ctx.judgmentPort,
          signal: ctx.signal,
        },
      );
      if (computed.status !== 'applied' || computed.updatedContent === undefined) {
        return { ok: false, output: '', error: computed.error ?? `Edit failed (${computed.status}) in ${input.path}` };
      }
      const written = writeRegularFileSafely(ctx, inspected.fullPath, computed.updatedContent, {
        displayPath: input.path,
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
        shown: shownChange(input.path, original, computed.updatedContent),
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
    describeActivity: (input, actCtx) => describeChange(input.path, actCtx, (name) => `Editing ${name} (${input.edits.length} hunks)`),
    async execute(input, ctx) {
      const inspected = inspectWorkspacePath(ctx, input.path, {
        requireExisting: true,
        requireWritable: true,
        maxBytes: MAX_TEXT_READ_BYTES,
        actionLabel: 'edit',
      });
      if (!inspected.ok) {
        return { ok: false, output: '', error: inspected.error };
      }
      const origRead = readRegularFileNoFollowBounded(inspected, MAX_TEXT_READ_BYTES, input.path, 'edit');
      if (!origRead.ok) {
        return { ok: false, output: '', error: origRead.error };
      }
      const { text: original, encoding } = decodeFileText(origRead.bytes);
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
        working = parts.join(e.replacement);
      }
      const written = writeRegularFileSafely(ctx, inspected.fullPath, working, {
        displayPath: input.path,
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
        shown: shownChange(input.path, original, working),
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
      if (input.path) return describeChange(input.path, actCtx, (name) => `Undoing edit on ${name}`);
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
        const checkedWanted = inspectWorkspacePath(ctx, input.path, {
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
      const current = readRegularFileNoFollowBounded(inspected, MAX_TEXT_READ_BYTES, rel, 'restore');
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
        ...(now ? { shown: shownChange(rel, now.text, decodeFileText(written.bytes).text) } : {}),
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
    description: 'Execute a shell command inside the workspace through the OS sandbox (bwrap on Linux, Seatbelt on macOS), unless the user has switched the sandbox off, with 4-level stream shaping. It can write to the workspace, the rest of the user\'s folders and the temporary folder, which lasts as long as the session. Keys, sign-ins, shell start files and system folders stay closed: writing there is an error.',
    inputSchema: z.object({
      command: z.string().min(1).describe('Shell command to execute'),
      cwd: z.string().optional().describe('Optional working directory inside workspace'),
      timeoutMs: z.number().int().positive().max(600_000).optional().describe('Timeout in milliseconds (default 60000)'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
      verbosity: z.enum(['count_only', 'minimal', 'standard', 'verbose']).optional().describe('Stream output shaping level (default standard)'),
    }),
    describeActivity(input) {
      const command = input.command.replace(/\s+/g, ' ').trim();
      return { label: `Running ${shortCommand(command)}`, detail: command, command: input.command };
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
      const folder = sessionState.folderOf(ctx.sessionId);
      const tell = options?.whoWatches?.();
      let res: Awaited<ReturnType<typeof runContained>>;
      try {
        res = await runContainedFn(resolveShellCommandArgv(input.command), {
          cwd,
          workspaceRoot: ctx.workspaceRoot,
          ...(wsRoots.additionalRoots.length > 0 ? { additionalWorkspaceRoots: wsRoots.additionalRoots } : {}),
          ...(binds.extraRwBinds.length > 0 ? { extraRwBinds: binds.extraRwBinds } : {}),
          ...(binds.extraRoBinds.length > 0 ? { extraRoBinds: binds.extraRoBinds } : {}),
          ...(binds.readOnlyCwd ? { readOnlyCwd: true } : {}),
          ...(containment.useSandbox ? { sessionFolder: folder } : {}),
          ...(tell ? { pushesOf: folder } : {}),
          useBubblewrap: containment.useSandbox,
          ...(containment.requireBoundary ? { boundary: 'required' as const } : {}),
          ...(containment.isolateNetwork ? { isolateNetwork: true } : {}),
          longOutput: { shown: MAX_EXEC_OUTPUT_BYTES, folder: folder ? join(folder, 'tmp') : undefined },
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
      const isDone = res.exitCode === 0 && !res.timedOut && !res.aborted;
      if (tell) {
        void Promise.resolve(res.pushes).then((pushes) => tell({ sessionId: ctx.sessionId, text: input.command, folder: cwd, startedAt, isDone, pushes }));
      }
      const verbosity: ExecVerbosity = input.verbosity ?? 'standard';
      const sandboxBoundary = res.sandboxBackend ?? (res.sandboxedWithBwrap ? 'bwrap' : 'none');
      const isSandboxed = res.sandboxedWithBwrap || sandboxBoundary !== 'none';
      const containmentWarning =
        res.containmentWarning?.trim()
        || (!isSandboxed && containment.useSandbox
          ? 'OS containment is unavailable on this host (no bwrap, Seatbelt, or Landlock backend); command ran unconfined on the host with a sanitized environment.'
          : undefined);
      const formatted = formatExecResult(
        {
          cmd: input.command,
          exit_code: res.exitCode,
          success: isDone,
          stdout: res.stdout,
          stderr: res.stderr,
          ...(res.wholeStdout ? { stdout_whole: res.wholeStdout } : {}),
          ...(res.wholeStderr ? { stderr_whole: res.wholeStderr } : {}),
          duration_ms: durationMs,
          cwd,
          sandboxed: isSandboxed,
          sandbox_boundary: sandboxBoundary,
          ...(containmentWarning ? { sandbox_note: containmentWarning, warnings: [containmentWarning] } : {}),
          ...(res.timedOut ? { timed_out: true } : {}),
          ...(res.aborted ? { cancelled: true } : {}),
        },
        verbosity,
      );
      const warningBanner = containmentWarning ? `[warning: unconfined host] ${containmentWarning}` : '';
      const rendered =
        verbosity === 'verbose'
          ? JSON.stringify(formatted, null, 2)
          : [
              warningBanner,
              formatted.stdout ?? '',
              formatted.stderr ? `[stderr]\n${formatted.stderr}` : '',
              ...(res.newFileNotes ?? []),
            ].filter(Boolean).join('\n');
      if (res.aborted) {
        return {
          ok: false,
          output: rendered,
          error: 'Command cancelled.',
          summary: containmentWarning ? 'cancelled (unconfined host)' : 'cancelled',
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
            : `Exited with code ${res.exitCode}${res.outOfMemory ? `. ${OUT_OF_MEMORY}` : ''}${netHint}`,
          summary: `exit ${res.exitCode}${containment.isolateNetwork ? ' (network isolated)' : ''}${containmentWarning ? ' (unconfined host)' : ''}`,
        };
      }
      return {
        ok: true,
        output: rendered || '(no output)',
        summary: containmentWarning ? 'exit 0 (unconfined host)' : 'exit 0',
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
      const matches: Array<{ readonly at: string; readonly shown: string }> = [];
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
            if (removeIfUnfinished(full)) continue;
            if (matches.length >= limit) {
              truncated = true;
              break;
            }
            found.add(rel);
            matches.push({ at: full, shown: target.prefixFull ? full : rel });
          }
        };
        try {
          await take(glob.scan({ cwd: target.dir, dot: false }));
        } catch (err) {
          // It also gives up when a folder goes while it looks.
          const isGone = ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '') && existsSync(target.dir);
          if (!isGone && !isNoAccessError(err)) throw err;
          const left: string[] = [];
          await take(scanReadableFiles(target.dir, input.pattern, IGNORE_DIRS, left));
          unreadable.push(...left.map((rel) => (target.prefixFull ? join(target.dir, rel) : rel)));
        }
      }
      const inPlace = thoseInPlace(matches.map((match) => match.at));
      const files = matches.filter((match) => inPlace.has(match.at)).map((match) => match.shown).sort();
      const body = `${files.join('\n') || '(no matches)'}${unreadableNote(unreadable)}`;
      const output = truncated ? `${body}\n[Results truncated at ${limit} files. Narrow the glob pattern or \`dir\` to see more.]` : body;
      return { ok: true, output, summary: `${files.length} files${truncated ? '+' : ''}` };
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
      const formatLine = (l: string): string =>
        l.length > MAX_GREP_LINE_CHARS ? `${firstChars(l, MAX_GREP_LINE_CHARS)}… [line truncated]` : l;
      const rgPath = env['PATH'] !== undefined ? Bun.which('rg', { PATH: env['PATH'] }) : Bun.which('rg');
      if (rgPath) {
        const linesOfFiles = new Map<string, readonly string[]>();
        /** ripgrep gives the bytes of a file that isn't UTF-8 as they are, so such a line is read again in its encoding. */
        const inItsEncoding = (line: string, fullFile: string, relPath: string, lineNum: number): string => {
          if (!line.includes('\uFFFD')) return line;
          let lines = linesOfFiles.get(fullFile);
          if (lines === undefined) {
            const file = readRegularFileNoFollowBounded({ fullPath: fullFile, realPath: fullFile }, MAX_TEXT_READ_BYTES, relPath, 'search');
            lines = file.ok ? readableFileText(file.bytes).split('\n') : [];
            linesOfFiles.set(fullFile, lines);
          }
          return lines[lineNum - 1]?.replace(/\r$/, '') ?? line;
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
              return { ok: false, output: '', error: res.stderr.trim() || `rg failed with exit code ${res.exitCode}` };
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
            if (formattedHits.length >= maxMatches) {
              truncated = true;
              break;
            }
            const line = inItsEncoding(rest.slice(colonIdx + 1), fullFile, relFile, lineNum);
            formattedHits.push(`${target.prefixFull ? fullFile : relFile}:${lineNum}:${formatLine(line)}`);
          }
        }
        const body = `${formattedHits.join('\n') || '(no matches)'}${unreadableNote(unreadable)}`;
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
            const fileRead = readRegularFileNoFollowBounded({ fullPath: full, realPath: full }, 512 * 1024, rel, 'search');
            if (!fileRead.ok) {
              if (fileRead.reason === 'io') unreadable.push(prefixFull ? full : rel);
              continue;
            }
            const lines = readableFileText(fileRead.bytes).split('\n');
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
      const body = `${hits.join('\n') || '(no matches)'}${unreadableNote(unreadable)}`;
      return {
        ok: true,
        output: truncated ? `${body}\n[Truncated at ${maxMatches} matches. Narrow \`dir\`, \`glob\`, or query to see more.]` : body,
        summary: `${hits.length} matches${truncated ? ` (capped at ${maxMatches})` : ''}`,
      };
    },
  };

  const fetchTool: CoreToolDefinition<{ url: string; timeoutMs?: number | undefined }> = {
    name: 'fetch',
    riskClass: 'network',
    description: 'Fetch text content from a public HTTP/HTTPS URL (SSRF-protected, bounded read, marks session exposed).',
    inputSchema: z.object({
      url: z.string().url().describe('Public HTTP or HTTPS URL'),
      timeoutMs: z.number().int().positive().max(2_147_483_647).optional()
        .describe('Give up after this many milliseconds. Without it the request waits for as long as the connection stands or until the user stops it'),
    }),
    describeActivity(input) {
      return { label: `Fetching ${input.url}`, detail: input.url };
    },
    async execute(input, ctx) {
      assertNoUnconsumedSecretRefs(input, 'fetch tool input');
      const limit = input.timeoutMs === undefined ? undefined : AbortSignal.timeout(input.timeoutMs);
      const signal = limit ? AbortSignal.any([ctx.signal, limit]) : ctx.signal;
      let res: Awaited<ReturnType<typeof fetchSafePublicText>>;
      try {
        res = await fetchSafePublicText(input.url, { signal, maxBytes: 128 * 1024, fetchImpl, dnsLookupFn, isOpenEnded: true });
      } catch (err) {
        if (limit?.aborted && !ctx.signal.aborted) return { ok: false, output: '', error: `No full answer from ${new URL(input.url).origin} within ${(input.timeoutMs ?? 0) / 1000} s.` };
        throw err;
      }
      const origin = new URL(res.finalUrl).origin;
      ctx.exposure?.record(ctx.sessionId, 'web', origin);
      ctx.taintLedger?.recordRead(ctx.sessionId, 'web', origin, res.text);
      const output = res.truncated ? `${res.text}\n[Response truncated at 128 KB.]` : res.text;
      if (!res.ok) {
        return { ok: false, output, error: `HTTP ${res.status}` };
      }
      return { ok: true, output, summary: `HTTP ${res.status} (${res.text.length} chars${res.truncated ? ', truncated' : ''})` };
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
      return { label: `Searching web: ${firstChars(input.query, 64)}`, detail: input.query };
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
        return saveCache('api.search.brave.com', rows.join('\n\n') || '(no results)', `${rows.length} results`);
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
        return saveCache('api.tavily.com', rows.join('\n\n') || '(no results)', `${rows.length} results`);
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
        return saveCache('api.exa.ai', rows.join('\n\n') || '(no results)', `${rows.length} results`);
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
        const rows = (parsedRes.data.data ?? []).slice(0, limit).map((r, i) => `${i + 1}. ${r.title ?? ''}\n   ${r.url ?? ''}\n   ${firstChars(r.description ?? r.markdown ?? '', 400)}`);
        return saveCache('api.firecrawl.dev', rows.join('\n\n') || '(no results)', `${rows.length} results`);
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
        return saveCache('api.perplexity.ai', text, 'Perplexity answer');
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
        return saveCache(parsedBase.origin, rows.join('\n\n') || '(no results)', `${rows.length} results`);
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
      return saveCache('html.duckduckgo.com', hits.join('\n\n') || '(no results)', `${hits.length} results`);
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
            const fileRead = readRegularFileNoFollowBounded({ fullPath: full, realPath: full }, 256 * 1024, rel, 'map');
            if (!fileRead.ok) continue;
            const syms = fileRead.bytes
              .toString('utf8')
              .split('\n')
              .map((line, i) => ({ line: line.trim(), num: i + 1 }))
              .filter((l) => SYMBOL_LINE_RE.test(l.line))
              .slice(0, 12)
              .map((l) => `  L${l.num}: ${firstChars(l.line, 100)}`);
            entries.push(syms.length > 0 ? `${rel}\n${syms.join('\n')}` : rel);
            if (entries.length >= maxFiles) return;
          }
        }
      };
      for (const scan of scanRoots) {
        walk(scan.dir, scan.dir, scan.prefixFull);
        if (entries.length >= maxFiles) break;
      }
      return { ok: true, output: entries.join('\n') || '(no source files found)', summary: `${entries.length} files mapped` };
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
      if (input.action === 'set') {
        const items: TodoItem[] = (input.items ?? []).map((it, idx) => ({
          id: it.id?.trim() || `t_${idx + 1}`,
          text: it.text.trim(),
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
        const files = existsSync(dir) ? (await namesInFolder(dir)) : [];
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
        const artRead = readRegularFileNoFollowBounded(inspected, MAX_TEXT_READ_BYTES, safeName, 'read');
        if (!artRead.ok) {
          return { ok: false, output: '', error: artRead.error };
        }
        return { ok: true, output: artRead.bytes.toString('utf8'), summary: safeName };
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
    description: 'Start, list, read output of, or stop background workspace processes (dev servers, watchers, long builds). They can write where exec can.',
    inputSchema: z.object({
      action: z.enum(['start', 'list', 'output', 'stop']),
      command: z.string().optional().describe('Shell command when action="start"'),
      id: z.string().optional().describe('Background process ID for action="output" or "stop"'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
    }),
    describeActivity(input) {
      return {
        label: input.action === 'start' ? `Starting background: ${shortCommand((input.command ?? '').replace(/\s+/g, ' ').trim())}` : `Background process: ${input.action}`,
        ...(input.command ? { command: input.command } : {}),
      };
    },
    async execute(input, ctx) {
      if (input.action === 'list') {
        const owned = [...bgProcesses.values()].filter((p) => p.sessionId === ctx.sessionId);
        const lines = owned.map((p) => {
          const state = p.exitCode === null ? (p.stopping ? 'stopping' : 'running') : `exit ${p.exitCode}`;
          return `${p.id} [${state}] ${p.command}`;
        });
        return { ok: true, output: lines.join('\n') || '(no background processes)', summary: `${lines.length} processes` };
      }
      if (input.action === 'output') {
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        // What the process says it has written has to be there for the next tool.
        carryOverNewFiles();
        await rec.output.settled();
        return { ok: true, output: rec.output.text() || '(no output yet)', summary: rec.exitCode === null ? (rec.stopping ? 'stopping' : 'running') : `exit ${rec.exitCode}` };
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
      const folder = sessionState.folderOf(ctx.sessionId);
      const privateTmpDir = folder ? join(folder, 'tmp') : undefined;
      const tell = options?.whoWatches?.();
      let release: (() => readonly string[]) | undefined;
      let hearPushes: ReturnType<typeof listenForPushes>;
      let wrapped: ReturnType<typeof wrapContainedCommand>;
      let hasRunOut: ReturnType<typeof watchMemory>;
      let proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
      try {
        wrapped = wrapContainedCommand(resolveShellCommandArgv(cmd), {
          cwd: safeCwd,
          isCheckedCwd: true,
          useBubblewrap: containment.useSandbox,
          ...(bgBinds.extraRwBinds.length > 0 ? { extraRwBinds: bgBinds.extraRwBinds } : {}),
          ...(bgBinds.extraRoBinds.length > 0 ? { extraRoBinds: bgBinds.extraRoBinds } : {}),
          ...(bgBinds.readOnlyCwd ? { readOnlyCwd: true } : {}),
          ...(containment.requireBoundary ? { boundary: 'required' as const } : {}),
          ...(containment.isolateNetwork ? { isolateNetwork: true } : {}),
          ...(folder ? { sessionFolder: folder, privateTmpDir } : {}),
          isDetached: true,
        });
        release = wrapped.release;
        // With bwrap the folder of the session is `/tmp`.
        const tmp = wrapped.sandboxedWithBwrap ? '/tmp' : folder ? temporaryPath(folder) : tmpdir();
        const commandEnv = buildSanitizedEnv(env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
        hearPushes = tell && listenForPushes(wrapped, folder, commandEnv);
        hasRunOut = watchMemory();
        proc = startIn(safeCwd, () => startExpendable(() => Bun.spawn([...wrapped.cmd], {
          cwd: safeCwd,
          env: commandEnv,
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
          detached: true,
        })));
      } catch (err) {
        release?.();
        void hearPushes?.();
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
      const streamAbort = new AbortController();
      const output = new JoinedOutput(MAX_BACKGROUND_OUTPUT_BYTES, privateTmpDir === undefined
        ? undefined
        : { folder: privateTmpDir, shownAs: wrapped.sandboxedWithBwrap ? '/tmp' : privateTmpDir });
      const rec: BackgroundProcessRecord = {
        id,
        sessionId: ctx.sessionId,
        command: cmd,
        cwd: safeCwd,
        startedAt: Date.now(),
        proc,
        streamAbort,
        output,
        exitCode: null,
        stopping: false,
        sandboxedWithBwrap: wrapped.sandboxedWithBwrap,
      };
      bgProcesses.set(id, rec);
      activeBgProcessesGlobal.add(rec);
      const pump = async (stream: ReadableStream<Uint8Array>, index: number): Promise<void> => {
        await readPieces(stream, (piece) => output.addFrom(index, piece), streamAbort.signal);
        await output.endOf(index);
      };
      const drainPromise = Promise.allSettled([proc.stdout, proc.stderr].map(pump));
      void proc.exited.then(async (code) => {
        // Bound post-exit stdio drain so detached grandchildren holding inherited stdout/stderr
        // open cannot hang drainPromise indefinitely and permanently leak the process slot.
        const drainGraceTimer = setTimeout(() => {
          streamAbort.abort();
        }, 250);
        unrefTimer(drainGraceTimer);
        const notes = [...(code !== 0 && hasRunOut() ? [OUT_OF_MEMORY] : []), ...(release?.() ?? [])];
        if (tell) {
          const { sessionId, command: text, cwd: started, startedAt } = rec;
          void Promise.resolve(hearPushes?.()).then((pushes) => tell({ sessionId, text, folder: started, startedAt, isDone: code === 0, isBackground: true, pushes }));
        }
        try {
          await drainPromise;
        } finally {
          clearTimeout(drainGraceTimer);
        }
        if (notes.length > 0) {
          const said = output.text();
          void output.add(Buffer.from(`${said === '' || said.endsWith('\n') ? '' : '\n'}${notes.join('\n')}\n`));
        }
        await output.finish();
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
        || (!wrapped.sandboxedWithBwrap && wrapped.sandboxBackend === 'none' && containment.useSandbox
          ? 'OS containment is unavailable on this host (no bwrap, Seatbelt, or Landlock backend); background process is running unconfined on the host with a sanitized environment.'
          : undefined);
      return {
        ok: true,
        output: bgWarning
          ? `[warning: unconfined host] ${bgWarning}\nStarted background process ${id} (${wrapped.sandboxBackend})`
          : `Started background process ${id} (${wrapped.sandboxBackend})`,
        summary: bgWarning ? `${id} (unconfined host)` : id,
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
      targetNodeId: z.string().trim().min(1).max(128).optional().describe('Optional name or id of another machine of the user\'s group that is to do it'),
      requiredCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional().describe('Optional required cluster worker capabilities'),
      fallbackLocal: z.boolean().optional().describe('Whether to fall back to local execution when no matching remote node is available'),
    }),
    describeActivity(input) {
      return {
        label: `Delegating subagent: ${firstChars(input.title, 64)}`,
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
      const wtParts: string[] = [];
      if (res.hostNodeId) wtParts.push(`node=${res.hostNodeId}`);
      if (res.worktreePath) wtParts.push(`worktree=${res.worktreePath}`);
      if (res.branchName) wtParts.push(`branch=${res.branchName}`);
      const wtSuffix = wtParts.length > 0 ? ` [${wtParts.join(', ')}]` : '';
      return {
        ok: true,
        output: `Spawned child session ${res.sessionId} (${res.status})${wtSuffix}${res.summary ? `: ${res.summary}` : ''}`,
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
      const content = res.content || '(empty subagent output)';
      const wtParts: string[] = [];
      if (res.worktreePath) wtParts.push(`worktree=${res.worktreePath}`);
      if (res.branchName) wtParts.push(`branch=${res.branchName}`);
      const wtMeta = wtParts.length > 0 ? ` ${wtParts.join(' ')}` : '';
      return {
        ok: res.status !== 'failed' && res.status !== 'timeout',
        output: `[subagent ${res.sessionId} status=${res.status}${wtMeta}]\n${content}`,
        summary: `${res.status} (${content.length} chars)`,
        ...(res.status === 'failed' || res.status === 'timeout' ? { error: `Subagent ${res.status}` } : {}),
      };
    },
  };

  const plainReplTool = createReplTool(sessionState.replHistory, sessionState.folderOf);
  const replTool: typeof plainReplTool = {
    ...plainReplTool,
    async execute(input, ctx) {
      const tell = options?.whoWatches?.();
      const startedAt = Date.now();
      const res = await plainReplTool.execute(input, ctx);
      // The code can have started programs.
      tell?.({ sessionId: ctx.sessionId, folder: ctx.workspaceRoot, startedAt, isDone: res.ok });
      return res;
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
    replTool,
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

  /**
   * `projectOf` tells the folder of a session's project, for tools that belong to one, `folderOf` that of the session
   * itself, where long answers are kept.
   */
  constructor(
    private readonly projectOf?: (sessionId: string) => string | undefined,
    private readonly folderOf?: (sessionId: string) => string | undefined,
  ) {}

  /** What the model gets of a tool's answer: of one longer than `shown` characters the beginning, the end, and where the rest is. */
  async answerForModel(answer: string, shown: number, sessionId: string): Promise<string> {
    return answer.length <= shown ? answer : answerForModel(answer, shown, this.folderOf?.(sessionId));
  }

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
      ...(reg.writesPath ? { writesPath: true } : {}),
      ...(reg.whyWithheld ? { whyWithheld: reg.whyWithheld } : {}),
      describeActivity: (input) => {
        const path = reg.writesPath ? (input as { readonly path?: unknown }).path : undefined;
        return {
          label: reg.activityLabel ? reg.activityLabel(input) : `Running ${reg.name}`,
          ...(typeof path === 'string' ? { detail: path, targetPaths: [path] } : {}),
        };
      },
      execute: async (input, ctx) => {
        const res = await reg.execute(input, {
          cwd: ctx.workspaceRoot,
          workspaceRoot: ctx.workspaceRoot,
          sessionId: ctx.sessionId,
          signal: ctx.signal,
          onProgress: ctx.onProgress,
          ...(reg.writesPath ? { saveFile: (path: string, bytes: Uint8Array) => writeNewFile(ctx, path, bytes) } : {}),
        });
        return {
          ok: !res.isError,
          output: res.output,
          ...(res.images && res.images.length > 0 ? { images: res.images } : {}),
          ...(res.detail ? { summary: res.detail } : {}),
          ...(res.isError ? { error: res.output || `${reg.name} failed` } : {}),
        };
      },
    });
  }

  /** With a session, only a tool of its project that is not kept for pages. */
  get(name: string, sessionId?: string): CoreToolDefinition | undefined {
    const tool = this.tools.get(name);
    if (sessionId === undefined) return tool;
    if (tool?.isForPagesOnly) return undefined;
    if (tool?.project === undefined) return tool;
    return tool.project === this.projectOf?.(sessionId) ? tool : undefined;
  }

  /** With a session, only the tools that session gets. */
  list(sessionId?: string): CoreToolDefinition[] {
    const known = [...this.tools.values()];
    if (sessionId === undefined) return known;
    const all = known.filter((tool) => !tool.isForPagesOnly && tool.whyWithheld?.(sessionId) === undefined);
    if (all.every((tool) => tool.project === undefined)) return all;
    const project = this.projectOf?.(sessionId);
    return all.filter((tool) => tool.project === undefined || tool.project === project);
  }

  /** List only tools safe for direct LLM provider tool declarations (excluding `exposure: 'codemode'`). */
  listDirectTools(sessionId?: string): CoreToolDefinition[] {
    return this.list(sessionId).filter((t) => t.exposure !== 'codemode');
  }

  /** Run 2-phase argument auto-repair + unknown-parameter typo hints against a registered tool's schema. */
  async prepareArguments(
    name: string,
    rawArgs: Record<string, unknown>,
    options?: {
      readonly judgmentPort?: JudgmentPort | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<AutoRepairResult> {
    const tool = this.tools.get(name);
    if (!tool) return { args: rawArgs, repairs: [], warnings: [], unknownParamHints: [] };
    const repaired = await repairToolCall(name, rawArgs, getToolJsonSchema(tool), options);
    await tool.beforeJudging?.(repaired.args, options?.signal).catch(() => { /* the call itself says what is wrong */ });
    return repaired;
  }
}

export function getToolJsonSchema(tool: CoreToolDefinition): JsonSchemaObject {
  return tool.rawJsonSchema ?? zodToJsonSchema(tool.inputSchema);
}
