import { closeSync, existsSync, lstatSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { CallAhead, CallDescription, FoundFile, LookAhead, ModuleToolRegistration, RiskClass, ToolFile, ToolOutput } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { wordsForRule, type ExposureTracker, type UntrustedContentLedger } from '@goodvibes/policy';
import {
  afterAskingGit,
  assertSafeWorkspaceDir,
  assertWithinAnyWorkspace,
  assertWithinWorkspace,
  buildSanitizedEnv,
  carryOverNewFiles,
  ContainmentUnavailableError,
  detectBubblewrapPath,
  endCommand,
  hasFinished,
  hasNetworkIsolationBackend,
  hasOsContainmentBackend,
  hasRoomForText,
  JoinedOutput,
  listenForPushes,
  markForCommand,
  openFolder,
  openGitServers,
  openInPlace,
  openSafePublic,
  OUT_OF_MEMORY,
  readOn,
  readPieces,
  removeIfUnfinished,
  resolveShellCommandArgv,
  rest,
  runContained,
  sessionFolder,
  sshAgentFor,
  startExpendable,
  startIn,
  startMarked,
  startWithOutputs,
  temporaryPath,
  watchMemory,
  whenWhole,
  wrapContainedCommand,
  type DnsLookupFn,
  type GitPush,
  type OutputEnd,
  type ProgramMark,
  type RestOfStream,
  type WithOutputs,
} from '@goodvibes/sandbox';
import { zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
import { repairToolCall, type AutoRepairResult } from './auto-repair.ts';
import { inspectWorkspacePath, placeBehindLinks, whyNotThere } from './symlink-paths.ts';
import { changeFile, lookAtChange, NotChanged, restore } from './atomic-file-edit.ts';
import type { EditInput, FileChange, MultiEditInput, WriteInput } from './file-edit-bytes.ts';
import { agentAnswer, agentBegun, NOT_WAITED_FOR } from './delegate-results.ts';
import { formatExecResult, type ExecVerbosity } from './exec-format.ts';
import { createReplTool, ReplHistoryStore } from './repl/index.ts';
import {
  escapesWorkspaceRelative,
  inspectMultiWorkspacePathNoSymlinks,
  inspectWorkspacePathNoSymlinks,
  resolveContainedWorkspaceBinds,
  resolveMultiWorkspaceTarget,
  resolveWorkspaceRoots,
  type PlaceOfFile,
  type WorkspacePathInspection,
} from './multi-workspace.ts';
import { fileSizeText, firstChars, managesAgentLabel, startsAgentLabel, WAIT_IS_OVER, waitsForAgentLabel } from '@goodvibes/contracts';
import { ChatMemoryHere, type ChatMemory } from './chat-memory.ts';
import { isNoAccessError } from './file-search.ts';
import { textToShow } from './file-text.ts';
import { findToChange, openToChange, putFile, readToChange } from './local-edit-files.ts';
import { findForTool, inspectReadPath, notAttached, notOpened, openForTool, openRegularFile, type SessionFiles } from './local-read-files.ts';
import { aboutGhSignIn } from './gh-sign-in.ts';
import { gitServersFor } from './git-servers.ts';
import { KeptEdits, stateOfFile } from './edit-history.ts';
import { largeFile, type LargeFilePlace } from './large-file-reader.ts';
import { answerForModel, LongAnswer } from './tool-result-truncation.ts';
import { paceProgress } from './mcp/progress.ts';
import { writeNewFile } from './file-create.ts';
import { timeLimit } from './plugins/validators.ts';
import { createRepoMapTool } from './repo-map.ts';
import { createGlobTool, createGrepTool } from './search-tools.ts';
import { HEAD_BYTES, MAX_TEXT_READ_BYTES, showFile, wholeSize } from './file-read-output.ts';
import { fromColumn, linesOfText, rangeOf, showFolder, type ReadInput } from './text-lines.ts';
import { parseToolInput } from './tool-input.ts';
import { hashOf, type NotedChange } from './edit-undo.ts';
import { WebPages } from './web-page.ts';
import { searchServiceFor, searchWeb } from './web-search.ts';

export {
  assertSafeWorkspaceRoots,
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
export { allFilesIn } from './file-listing.ts';
export { ChatMemoryHere, type ChatMemory, type ItemToKeep, type KeptItem, type KindOfMemory } from './chat-memory.ts';
export { imagesOfCall, mcpFiles, toolAttachments, withFileIds } from './tool-files.ts';
export * from './pdf-pages.ts';
export { beginningOfFile, bytesOfFile, countLines, readTextPart, type TextPart } from './large-file-reader.ts';
export { asAttachment, attachedAs, findNamedFile, sameFileAs, whyUnreadable, type NamedFile } from './mentioned-file.ts';
export { inspectWorkspacePath, placeBehindLinks, realPathOf, shownPlace, whyNotBehindLinks, type BehindLinks } from './symlink-paths.ts';
export { ChangedMeanwhile, changeFile, lookAtChange, NotChanged, whyTooLarge, type FileToChange, type HowToChange } from './atomic-file-edit.ts';
export type { EditInput, FileChange, MultiEditInput, WriteInput } from './file-edit-bytes.ts';
export type { FileOfConversation, SessionFiles } from './local-read-files.ts';
export { globAsData, grepAsData, SEARCH_RULES } from './serialized-search.ts';
export { globFiles, grepFiles, type FoundFiles, type FoundMatches, type GlobInput, type GrepInput } from './search-tools.ts';
export { pathsOnDisk, pathsOverlap } from './path-overlap.ts';
export type { CardTurn, ScriptCall } from './script-calls.ts';
export { NO_TEMPORARY_FILE } from './session-files.ts';
export { HEAD_BYTES, showFile, wholeSize } from './file-read-output.ts';
export { readWebPage } from './web-page.ts';
export { SEARCH_KEYS } from './web-search.ts';
export { fromColumn, MAX_READ_OUTPUT_CHARS, rangeOf, showFolder, type ReadInput, type SomeLines } from './text-lines.ts';

export { jsonSchemaToGeminiSchema } from './gemini-schema.ts';
export { withoutNull, zodToJsonSchema, type JsonSchemaObject } from './json-schema.ts';
export * from './batteries.ts';
export * from './edit-match.ts';
export * from './auto-repair.ts';
export * from './tool-input.ts';
export * from './tool-names.ts';
export { NOT_WAITED_FOR, toolTextForPeople } from './delegate-results.ts';
export * from './exec-format.ts';
export * from './repl/index.ts';
export * from './codemode/index.ts';
export * from './code-index/sqlite-vec-loader.ts';
export * from './code-index/embeddings.ts';
export * from './code-index/chunking.ts';
export * from './code-index/store.ts';
export { diskOf, isFolderGone } from './code-index/disk-of-folder.ts';
export { deleteCodeIndex, folderOfCodeIndex } from './code-index/index-thread.ts';
export * from './code-index/multi-root.ts';
export * from './code-index/entry-embeddings.ts';
export { wordsInText } from './code-index/match-excerpt.ts';
import { createRequestUserSecretTool, type SecretPrompts } from './secret-prompts.ts';
export * from './secret-prompts.ts';
export { paceProgress } from './mcp/progress.ts';
export * from './mcp/protocol.ts';
export * from './mcp/oauth-discovery.ts';
export * from './mcp/elicitation.ts';
export * from './mcp/tool-pinning.ts';
export { readMcpToolResult, type McpToolResult } from './mcp/tool-result.ts';
export * from './quickjs-module.ts';
export * from './plugins/trust.ts';
export * from './plugins/bundles.ts';
export * from './plugins/catalog-rules.ts';
export { removePluginFolders } from './plugins/plugin-folders.ts';
export * from './plugins/sandbox-worker.ts';
export * from './plugins/runtime-host.ts';
export {
  assertSafePublicHttpUrl,
  assertSafePublicHttpUrlResolved,
  isCloudMetadataHost,
  isRestrictedHost,
  readBoundedTextStream,
} from '@goodvibes/sandbox';
export {
  buildMcpToolInfos,
  DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES,
  extractMcpToolUiResourceUri,
  isMcpInputSchemaDeclarable,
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
  createUniversalHttpMcpHandler,
  McpStdioServer, OperatorMcpServer, serveOperatorMcp, tooLargeAnswer,
  type McpPromptDefinition, type McpResourceDefinition, type McpResourceTemplate,
  type McpStdioServerOptions, type OperatorMcpServerOptions,
  type UniversalHttpMcpHandler, type UniversalHttpMcpOptions,
} from './mcp-server.ts';

/** What a model gets to see of the output of one command, more of it from the beginning than from the end. */
export const MAX_EXEC_OUTPUT_BYTES = 32 * 1024;
const commandLimit = z.number().int().positive().optional()
  .describe('Ends the command after this many milliseconds. Without it the command runs until it is done.');
/** What `exec` takes in a session on another machine. */
export const remoteExecInput = z.object({
  command: z.string().min(1).describe('Shell command to execute'),
  cwd: z.string().optional().describe('Optional working directory inside the workspace'),
  timeoutMs: commandLimit,
});
const MAX_BACKGROUND_OUTPUT_BYTES = 64 * 1024;
/** What ended commands have put out stays in memory up to so many characters in all. That of the earlier ones goes into files. */
const ENDED_OUTPUTS_IN_MEMORY = 4 * 1024 * 1024;
/** The results of a search that are longer than this are asked for again. */
const MAX_KEPT_SEARCH_CHARS = 256 * 1024;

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

/** What a tool brought, once it is kept with the conversation. */
export interface KeptFile {
  /** Where commands and outside programs find it. */
  readonly path: string;
  /** Of one that is too large to stand in a message; see `AttachmentRecord`. */
  readonly storedAs?: string | undefined;
}

export type { ToolFile } from '@goodvibes/contracts';

/** What a call does, in the words the user is asked with, and to what. */
export interface FoundTarget {
  readonly label: string;
  readonly targetPaths: readonly string[];
  readonly placesThere?: ReadonlyMap<string, string> | undefined;
}

/** The calls of a reply that go on while the agent does something else, such as answering the user. */
export interface CallsBeside {
  list(): readonly { readonly callId: string; readonly toolName: string; readonly label: string; readonly startedAt: number }[];
  /** Whether it is one of them, or was until it ended. */
  knows(callId: string): boolean;
  /** How far one of them is, with what a command has written in about so many bytes; nothing when no such call goes on. */
  progress(callId: string, bytes: number): string | undefined;
  /** False when no such call goes on. */
  stop(callId: string): boolean;
}

export interface ToolExecutionContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly callsBeside?: CallsBeside | undefined;
  /** Set for a tool that a script calls: the script gets the text, its caller the pictures and files. */
  readonly passFiles?: ((given: Pick<ToolRunOutput, 'images' | 'files'>) => void) | undefined;
  /** Keeps what a tool brought with the conversation. Without it, a file too large for a message is lost. */
  readonly keepFile?: ((name: string, bytes: Buffer) => Promise<KeptFile>) | undefined;
  /** Gets the answer of an MCP tool as its server gave it, for the page of that tool. */
  readonly passMcpResult?: ((result: unknown) => void) | undefined;
  /** Shows at the call, in one line, how far the tool is, and since when, where the time matters; empty text takes it away. */
  readonly onProgress?: ((said: string, since?: number) => void) | undefined;
  /** Gets what gives the output of a command there is so far, in about so many bytes. */
  readonly onOutputBegun?: ((soFar: (bytes: number) => string) => void) | undefined;
  /** What the call was judged for. `again` has it judged once more when it turns out to act on something else. */
  readonly judged?: {
    readonly targetPaths: readonly string[];
    readonly again: (found: FoundTarget) => Promise<{ readonly allowed: boolean; readonly reason?: string | undefined }>;
  } | undefined;
  /** The user approved exactly this call. What a script calls has an answer of its own, never the one for the script. */
  readonly confirmedByUser?: true | undefined;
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
  const hasOsContainment = ctx.hasOsContainment
    ? ctx.hasOsContainment()
    : hasOsContainmentBackend();
  // The decision model only says that a command doesn't need the network. Where nothing can keep it off, it runs all the same.
  const isolateNetwork = input?.isolateNetwork === true
    || (ctx.isolateNetwork === true && (ctx.hasOsContainment ? hasOsContainment : hasNetworkIsolationBackend()));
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
  /** The call was stopped, and that has ended no work: this says what goes on. */
  readonly hasOnlyWaited?: boolean | undefined;
  /** How the agent can go on with a call that was cut off. It hears of it also when it gets nothing else of a stopped call. */
  readonly howToGoOn?: string | undefined;
}

export type ToolExposure = 'direct' | 'codemode';

export interface CoreToolDefinition<TInput = unknown> {
  readonly name: string;
  readonly riskClass: RiskClass;
  /**
   * A call that a restart cut off can simply be made again. Every tool of the class `read` counts as one. One of the class
   * `network` changes nothing then, and works beside other calls.
   */
  readonly isRepeatable?: boolean | undefined;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  /** Optional explicit JSON Schema (e.g. from MCP servers) overriding Zod conversion. */
  readonly rawJsonSchema?: JsonSchemaObject | undefined;
  /** The tool is one of a plugin: what it calls `command`, `args` or `patch` needn't be one, and is judged as what it is. */
  readonly ownsItsInput?: boolean | undefined;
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
  /** The tool as this session gets it, when it takes something else there. Its name and its class are the same. */
  readonly forSession?: ((sessionId: string) => CoreToolDefinition<TInput> | undefined) | undefined;
  /** For a tool with commands that run on SSH hosts: on which one this call does. */
  readonly hostOf?: ModuleToolRegistration['hostOf'];
  /** Whether this call only runs with `confirmedByUser`. */
  readonly needsUser?: ModuleToolRegistration['needsUser'];
  readonly actsOn?: ModuleToolRegistration['actsOn'];
  /** Whether it only looks at a call of the same reply that goes on beside, or ends it. That counts as reading. */
  isAboutOwnCall?(input: TInput, calls: CallsBeside): boolean;
  /** Finds out what only another computer knows, so that the call is described and judged by it. The call does without when it fails. */
  readonly beforeJudging?: ((input: unknown, signal: AbortSignal | undefined) => Promise<void>) | undefined;
  /**
   * Human-readable activity label shown live in WebUI/Desktop/CLI.
   * `amongOthers`: for the calls made at once by a script or in one answer of the model, what the class and the paths don't say.
   * `alone`: what it does depends on all that was done before it. `waits`: it is over once another agent has done its work.
   */
  describeActivity(input: TInput, context?: ToolActivityContext): CallDescription & { readonly amongOthers?: 'alone' | 'waits' | undefined };
  execute(input: TInput, ctx: ToolExecutionContext): Promise<ToolRunOutput>;
}

export interface ToolActivityContext extends Pick<Partial<ToolExecutionContext>, 'additionalWorkspaceRoots' | 'readOnlyWorkspaceRoots' | 'isReadOnlySession' | 'judgmentPort'> {
  readonly sessionId?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  /** Where a path leads that goes through a link on another computer, as far as that is known. */
  readonly placeOf?: ((path: string) => string | undefined) | undefined;
}

/** Describes a call with another input, such as one that a hook has made of it. Nothing when the tool doesn't take that. */
export async function describeCall(
  tool: CoreToolDefinition, input: unknown, { signal, ...context }: ToolActivityContext & { readonly signal?: AbortSignal | undefined },
): Promise<CallDescription | undefined> {
  const parsed = parseToolInput(tool.inputSchema, input);
  if (!parsed.success) return undefined;
  await tool.beforeJudging?.(input, signal).catch(() => { /* the call itself says what is wrong */ });
  try {
    return tool.describeActivity(parsed.data, context);
  } catch {
    return undefined;
  }
}

/** Whether a call with this path can be done. On another computer only that one knows. */
const lookAtPath = (path: string, { workspaceRoot, placeOf, ...context }: ToolActivityContext = {}): LookAhead | undefined =>
  (workspaceRoot === undefined || placeOf ? undefined : async () => ({ whyNot: whyNotThere({ ...context, workspaceRoot }, path) }));

/** A call that changes a file. When its path goes through a link, the user is asked about the file that is really changed. */
function describeChange(path: string, context: ToolActivityContext | undefined, label: (name: string) => string, change?: FileChange): ReturnType<CoreToolDefinition['describeActivity']> {
  const { workspaceRoot, placeOf } = context ?? {};
  const place = placeOf ? placeOf(path) : workspaceRoot === undefined ? undefined : placeBehindLinks({ ...context, workspaceRoot }, path);
  const lookAtIt = lookAtPath(path, context);
  return {
    label: label(place === undefined ? path : `${path}, which is ${place}`),
    detail: place ?? path,
    targetPaths: [path],
    lookAhead: lookAtIt && (async (signal) => {
      const { whyNot } = await lookAtIt(signal);
      if (whyNot !== undefined || !change || workspaceRoot === undefined) return { whyNot };
      return lookAtChange(change, () => findToChange({ ...context, workspaceRoot }, change), {
        judgmentPort: context?.judgmentPort, signal: signal ?? new AbortController().signal,
      });
    }),
  };
}

/** A wide window has room for this much of a command beside what came of it. */
const MAX_LABEL_COMMAND_CHARS = 160;

const shortCommand = (command: string): string =>
  (command.length <= MAX_LABEL_COMMAND_CHARS ? command : `${firstChars(command, MAX_LABEL_COMMAND_CHARS - 1)}…`);

export const MAX_CORE_TOOL_STATE_SESSIONS = 128;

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
  readonly proc: Bun.Subprocess<'ignore', OutputEnd, OutputEnd>;
  readonly streamAbort: AbortController;
  readonly output: JoinedOutput;
  readonly exitCode: null;
  stopping: boolean;
  /** Its session is gone, and nobody can ask for its output any more. */
  isForgotten: boolean;
  readonly sandboxedWithBwrap: boolean;
  readonly processesAbove: number;
  readonly mark: ProgramMark;
}

/** What is left of a command in the background that has ended. */
interface EndedProcessRecord extends Pick<BackgroundProcessRecord, 'id' | 'sessionId' | 'command'> {
  readonly exitCode: number;
  readonly isStopped: boolean;
  /** What it has put out, or the file that holds it. */
  readonly output: string | { readonly file: string };
  /** The agent has read all of its output. */
  isRead: boolean;
}

const stateOfEnded = ({ isStopped, exitCode }: EndedProcessRecord): string => (isStopped ? 'stopped' : `exit ${exitCode}`);

function outputOfEnded({ output }: EndedProcessRecord): string {
  if (typeof output === 'string') return output;
  try {
    const fd = openInPlace(output.file);
    try {
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return `(what it has put out can't be read any more: ${err instanceof Error ? err.message : String(err)})`;
  }
}

function discardFile(file: string): void {
  try {
    rmSync(file, { force: true });
  } catch {
    // It goes with the folder it is in.
  }
}

/** What the built-in tools have of each session, until `clearSession`. */
export class CoreToolSessionState {
  /** What `todo` and `undo_edit` keep. */
  readonly memory: ChatMemory;
  readonly bgProcesses = new Map<string, BackgroundProcessRecord | EndedProcessRecord>();
  readonly replHistory: ReplHistoryStore;
  readonly maxSessions: number;
  /** The folder a session's commands have as `/tmp`. */
  readonly folderOf: (sessionId: string) => string | undefined;

  constructor(options?: {
    readonly maxSessions?: number | undefined;
    readonly folderOf?: ((sessionId: string) => string | undefined) | undefined;
    readonly memory?: ChatMemory | undefined;
  }) {
    this.memory = options?.memory ?? new ChatMemoryHere();
    this.folderOf = options?.folderOf ?? ((sessionId) => sessionFolder(sessionId));
    this.maxSessions = Math.max(1, Math.floor(options?.maxSessions ?? MAX_CORE_TOOL_STATE_SESSIONS));
    this.replHistory = new ReplHistoryStore(this.maxSessions);
  }

  /** It stays in the list until the agent takes it out or the session is gone. */
  keepEnded({ id, sessionId, command, stopping: isStopped }: BackgroundProcessRecord, exitCode: number, output: string): void {
    this.bgProcesses.set(id, { id, sessionId, command, exitCode, isStopped, output, isRead: false });
    let chars = 0;
    for (const ended of [...this.bgProcesses.values()].reverse()) {
      if (ended.exitCode === null || typeof ended.output !== 'string') continue;
      chars += ended.output.length;
      if (chars > ENDED_OUTPUTS_IN_MEMORY) this.putAway(ended, ended.output);
    }
  }

  /** Beside what the commands of the session see as `/tmp`, so that it is gone when the session is. */
  private putAway(ended: EndedProcessRecord, output: string): void {
    const folder = this.folderOf(ended.sessionId);
    if (folder === undefined) return;
    const file = join(folder, `${ended.id}.txt`);
    try {
      writeFileSync(file, output, { mode: 0o600, flag: 'wx' });
      this.bgProcesses.set(ended.id, { ...ended, output: { file } });
    } catch {
      // Without room on the disk it stays in memory.
      discardFile(file);
    }
  }

  forgetEnded({ id, output }: EndedProcessRecord): void {
    this.bgProcesses.delete(id);
    if (typeof output !== 'string') discardFile(output.file);
  }

  clearSession(sessionId: string): void {
    this.memory.forget(sessionId);
    this.replHistory.clearSession(sessionId);
    this.endBackground((rec) => rec.sessionId === sessionId);
  }

  /** When the program ends. What is kept for the chats stays. */
  clearAll(): void {
    this.replHistory.clear();
    this.endBackground(() => true);
  }

  private endBackground(isMeant: (rec: BackgroundProcessRecord | EndedProcessRecord) => boolean): void {
    for (const rec of [...this.bgProcesses.values()].filter(isMeant)) {
      if (rec.exitCode !== null) {
        this.forgetEnded(rec);
        continue;
      }
      rec.isForgotten = true;
      terminateBgProcess(rec);
    }
  }
}

const activeBgProcessesGlobal = new Set<BackgroundProcessRecord>();

function terminateBgProcess(rec: BackgroundProcessRecord): void {
  if (rec.stopping) return;
  rec.stopping = true;
  endCommand(rec, () => rec.streamAbort.abort());
}

/** Terminate all spawned background tool processes cleanly (e.g. on daemon shutdown). */
export function stopAllBackgroundProcesses(): void {
  for (const rec of [...activeBgProcessesGlobal]) {
    terminateBgProcess(rec);
  }
  activeBgProcessesGlobal.clear();
}

export interface DelegateToolPlacement {
  readonly nodeId?: string | undefined;
  readonly requiredCapabilities?: readonly string[] | undefined;
  readonly fallbackLocal?: boolean | undefined;
}

export interface DelegateToolRequest {
  readonly parentSessionId: string;
  /** The folder the one that asks works in. */
  readonly folder: string;
  readonly title: string;
  readonly prompt: string;
  readonly driverId?: string | undefined;
  readonly model?: string | undefined;
  readonly targetNodeId?: string | undefined;
  readonly placement?: DelegateToolPlacement | undefined;
  /** The project it is in, as the user calls it, on any of their machines. Only the assistant and its agents name one. */
  readonly project?: string | undefined;
  /** The entry of the assistant's list that it is about. */
  readonly item?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DelegateToolResponse {
  readonly sessionId: string;
  readonly status: string;
  readonly summary?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly hostNodeId?: string | undefined;
}

/** The work waits for a machine that is off, and begins by itself once it is on. `notYet` says so. */
export interface DelegatedForLater {
  readonly notYet: string;
  readonly summary: string;
}

export interface DelegateWaitRequest {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface DelegateWaitResponse {
  readonly sessionId: string;
  /** How the agent has ended. `timeout` or `NOT_WAITED_FOR` when it goes on, `waiting` when it goes on once its machine can be reached. */
  readonly status: string;
  readonly content: string;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
}

export interface DelegateManageRequest {
  readonly parentSessionId: string;
  readonly action: 'list' | 'look' | 'tell' | 'stop' | 'bring';
  /** For all but `list`. */
  readonly childSessionId?: string | undefined;
  /** What the agent is told. */
  readonly message?: string | undefined;
  /** For `bring`. */
  readonly conflicts?: DelegateBringRequest['conflicts'];
}

export interface DelegateBringRequest {
  readonly parentSessionId: string;
  readonly childSessionId: string;
  /** Whose files count where the project and the agent have both changed the same place. */
  readonly conflicts?: 'project' | 'agent' | undefined;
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
  readonly onDelegate?: ((req: DelegateToolRequest) => Promise<DelegateToolResponse | DelegatedForLater>) | undefined;
  /** Whether a session is one of the assistant's own, or an agent of it: those hand work off into any project of the user. */
  readonly handsOffAs?: ((sessionId: string) => 'assistant' | 'agent' | undefined) | undefined;
  /** The models the user has chosen for agents, in words for the one that starts them. Empty when there are none. */
  readonly modelsForAgents?: (() => string) | undefined;
  readonly onDelegateWait?: ((req: DelegateWaitRequest) => Promise<DelegateWaitResponse>) | undefined;
  /** Gives what the model reads. Without it there is no tool for it. */
  readonly onDelegateManage?: ((req: DelegateManageRequest) => Promise<string>) | undefined;
  /** The same for the work of an agent that has a copy of the project. */
  readonly onDelegateBring?: ((req: DelegateBringRequest) => Promise<string>) | undefined;
  readonly titleOfAgent?: ((sessionId: string) => string | undefined) | undefined;
  readonly readAttachment?: ((sessionId: string, idAndName: string, signal: AbortSignal | undefined) => Promise<AttachedFile | undefined>) | undefined;
  readonly sessionState?: CoreToolSessionState | undefined;
  readonly secretPrompts?: SecretPrompts | undefined;
  /** Whether somebody wants to hear of a command that starts now, once it has ended. */
  readonly whoWatches?: (() => ((command: EndedCommand) => void) | undefined) | undefined;
  /** All the tools that the agent of a session has. */
  readonly toolsOf?: ((sessionId: string) => readonly CoreToolDefinition[]) | undefined;
}): CoreToolDefinition[] {
  const env = options?.env ?? process.env;
  const secretResolver = options?.secretResolver;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const dnsLookupFn = options?.dnsLookupFn;
  const runContainedFn = options?.runContainedImpl ?? runContained;
  const unresolvedSecretRefRe = /^(?:(?:Bearer|Basic|Token)\s+)?(?:op|secret|goodvibes):\/\//i;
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
  const { memory } = sessionState;
  const keptEdits = new KeptEdits(memory);
  const bgProcesses = sessionState.bgProcesses;

  /** For `describeActivity` of a command. Without the sandbox only one in the background gets the session's folder. */
  const temporaryFoldersFor = (
    { requireSandbox, isolateNetwork }: { readonly requireSandbox?: boolean | undefined; readonly isolateNetwork?: boolean | undefined },
    sessionId: string | undefined,
    isBackground: boolean,
  ) => (isSandboxed: boolean): Readonly<Record<string, string>> | undefined => {
    const isInSandbox = isSandboxed || requireSandbox === true || isolateNetwork === true;
    if (!isInSandbox && !isBackground) {
      const { TMPDIR = '', TEMP = '', TMP = '' } = process.env;
      return { TMPDIR, TEMP, TMP };
    }
    const folder = sessionId && sessionState.folderOf(sessionId);
    if (!folder) return undefined;
    // With Bubblewrap that folder is `/tmp`.
    const given = isInSandbox && detectBubblewrapPath() ? '/tmp' : temporaryPath(folder);
    return { TMPDIR: given, TEMP: given, TMP: given };
  };

  type BoundedNoFollowReadResult =
    | { readonly ok: true; readonly bytes: Buffer }
    | { readonly ok: false; readonly reason: 'missing' | 'symlink' | 'directory' | 'not-regular-file' | 'too-large' | 'io'; readonly error: string };

  const readRegularFileNoFollowBounded = async (
    at: PlaceOfFile,
    maxBytes: number,
    label: string,
    actionLabel = 'read',
  ): Promise<BoundedNoFollowReadResult> => {
    const opened = openRegularFile(at, label, actionLabel);
    if (!opened.ok) return opened;
    const { fd } = opened;
    try {
      const st = await whenWhole(fd, at.realPath);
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
      return { ok: true, bytes: Buffer.concat(chunks, total) };
    } finally {
      closeSync(fd);
    }
  };

  /** The file is saved by now, so the edit doesn't fail when this does. */
  const noteChange = async (sessionId: string, path: string, change: NotedChange): Promise<string | undefined> => {
    try {
      await keptEdits.note(sessionId, path, change);
    } catch (err) {
      return `\`undo_edit\` can't take this change back, because it could not be noted: ${err instanceof Error ? err.message : String(err)}`;
    }
    return change === 'unseen' ? '`undo_edit` can\'t take this change back: the file that was there was too large to be read first.' : undefined;
  };

  const change = (what: FileChange, ctx: ToolExecutionContext): Promise<ToolRunOutput> => changeFile(what, {
    open: (isLastTry) => openToChange(ctx, what, isLastTry, (path, changed) => noteChange(ctx.sessionId, path, changed)),
    isKept: true,
  }, ctx);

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
    describeActivity(input, actCtx) {
      const range = input.startLine ? `:${input.startLine}${input.endLine ? `-${input.endLine}` : ''}` : '';
      const pages = input.pages === undefined ? '' : `, ${/^\s*\d+\s*$/.test(input.pages) ? 'page' : 'pages'} ${input.pages.trim()}`;
      const isAttached = input.path.startsWith(ATTACHMENT_PATH);
      const name = `${isAttached ? attachedName(input.path) : input.path}${range}${pages}`;
      return { label: `Reading ${name}`, detail: name, ...(isAttached ? { targetPaths: [] } : { targetPaths: [input.path], lookAhead: lookAtPath(input.path, actCtx) }) };
    },
    async execute(input, ctx) {
      if (input.path.startsWith(ATTACHMENT_PATH)) {
        const file = await options?.readAttachment?.(ctx.sessionId, input.path.slice(ATTACHMENT_PATH.length), ctx.signal);
        if (!file) return { ok: false, output: '', error: notAttached(input.path) };
        return 'file' in file
          ? showFile(input, largeFile(file, rangeOf(input), ctx.signal), ctx.signal)
          : readBytes(input, file.bytes, ctx.signal, file.text);
      }
      let inspected: ReturnType<typeof inspectReadPath>;
      try {
        inspected = inspectReadPath(ctx, input.path, sessionState.folderOf(ctx.sessionId));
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
      const textRead = await readRegularFileNoFollowBounded(inspected, wholeSize(input.path), input.path, 'read');
      if (textRead.ok) return readBytes(input, textRead.bytes, ctx.signal);
      return textRead.reason === 'too-large'
        ? showFile(input, largeFile({ file: inspected.realPath }, rangeOf(input), ctx.signal), ctx.signal)
        : { ok: false, output: '', error: textRead.error };
    },
  };

  const writeTool: CoreToolDefinition<WriteInput> = {
    name: 'write',
    riskClass: 'write',
    description: 'Create or overwrite a file inside the workspace (snapshots previous content for undo_edit).',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      content: z.string().describe('Full text content to write'),
    }),
    describeActivity: (input, actCtx) => describeChange(input.path, actCtx, (name) => `Writing ${name}`, { tool: 'write', input }),
    execute: (input, ctx) => change({ tool: 'write', input }, ctx),
  };

  const editTool: CoreToolDefinition<EditInput> = {
    name: 'edit',
    riskClass: 'write',
    description: 'Edit a workspace file using exact, whitespace-normalized, fuzzy, regex, AST-symbol, or ast_pattern matching (or edit a .ipynb cell).',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      target: z.string().min(1).optional().describe('Existing text/pattern to find (optional when find_base64 or cellIndex is provided)'),
      find_base64: z.string().optional().describe('Base64-encoded find text (wins over target; refused if both are given and disagree)'),
      replacement: z.string().optional().describe('Replacement text (defaults to empty string to delete match). In regex mode `$1` is what the first group matched, `$0` the whole match, and `$$` a dollar sign'),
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
      describeChange(input.path, actCtx, (name) => `Editing ${name}${input.cellIndex !== undefined ? ` [cell ${input.cellIndex}]` : ''}`, { tool: 'edit', input }),
    execute: (input, ctx) => change({ tool: 'edit', input }, ctx),
  };

  const multiEditTool: CoreToolDefinition<MultiEditInput> = {
    name: 'multi_edit',
    riskClass: 'write',
    description: 'Atomically apply multiple exact text edits to a single workspace file (rolls back if any edit fails).',
    inputSchema: z.object({
      path: z.string().min(1).describe('File path inside workspace'),
      edits: z.array(z.object({
        target: z.string().min(1).optional().describe('Existing text to find (optional when find_base64 is provided)'),
        find_base64: z.string().optional().describe('Base64-encoded find text (wins over target; refused if both are given and disagree)'),
        replacement: z.string().optional().describe('Replacement text (optional when replace_base64 is provided; an empty string deletes the match)'),
        replace_base64: z.string().optional().describe('Base64-encoded replacement text'),
        replaceAll: z.boolean().optional(),
      })).min(1).describe('Ordered list of edits to apply atomically'),
    }),
    describeActivity: (input, actCtx) => describeChange(input.path, actCtx, (name) => `Editing ${name} (${input.edits.length} hunks)`, { tool: 'multi_edit', input }),
    execute: (input, ctx) => change({ tool: 'multi_edit', input }, ctx),
  };

  /** What `undo_edit` would change. Why it can't be done it says itself: that also decides which edit comes next. */
  const lookAtUndo = async (sessionId: string | undefined, context: ToolActivityContext | undefined, path: string | undefined, signal: AbortSignal | undefined): Promise<CallAhead> => {
    const { workspaceRoot } = context ?? {};
    if (sessionId === undefined || workspaceRoot === undefined) return {};
    const at = { ...context, workspaceRoot };
    const asked = path === undefined ? undefined : inspectWorkspacePath(at, path, { actionLabel: 'restore', requireWritable: true });
    if (asked && !asked.ok) return { whyNot: asked.error };
    const entry = keptEdits.next(sessionId, asked?.fullPath);
    if (!entry || typeof entry.change === 'string') return {};
    const inspected = inspectMultiWorkspacePathNoSymlinks(at, entry.path, { displayPath: path ?? entry.path, actionLabel: 'restore', requireWritable: true });
    if (!inspected.ok) return {};
    const name = relative(inspected.matchedRoot, entry.path);
    const found = await readToChange(inspected, name, 'restore');
    const change = await keptEdits.toTakeBack(sessionId, entry.name, entry.change, found?.bytes, found?.bytes && hashOf(found.bytes));
    const restored = await restore(name, change, found?.bytes, signal ?? new AbortController().signal);
    return typeof restored === 'string' ? {} : { change: restored.shown };
  };

  const undoEditTool: CoreToolDefinition<{ path?: string | undefined }> = {
    name: 'undo_edit',
    riskClass: 'write',
    description: 'Take back your most recent edit of a file (or of the last edited file in this session). Later changes to other lines are kept.',
    inputSchema: z.object({
      path: z.string().optional().describe('Optional workspace file path to restore; defaults to most recently edited file'),
    }),
    describeActivity(input, actCtx) {
      const sessionId = actCtx?.sessionId;
      if (input.path) {
        const described = describeChange(input.path, actCtx, (name) => `Undoing edit on ${name}`);
        return { ...described, lookAhead: (signal) => lookAtUndo(sessionId, actCtx, input.path, signal) };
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
      const next = sessionId === undefined ? undefined : keptEdits.next(sessionId);
      const target = next && formatTarget(next.path);
      return {
        label: `Undoing edit${target ? ` on ${target}` : ''}`,
        detail: target,
        ...(target ? { targetPaths: [target] } : {}),
        lookAhead: (signal) => lookAtUndo(sessionId, actCtx, undefined, signal),
        amongOthers: 'alone',
      };
    },
    execute: (input, ctx) => keptEdits.inTurn(ctx.sessionId, async (): Promise<ToolRunOutput> => {
      const whatIsKept = 'Only edits made in this session with `write`, `edit` or `multi_edit` can be.';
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
      const entry = keptEdits.next(ctx.sessionId, wanted);
      if (!entry) return { ok: false, output: '', error: `There is no edit ${input.path ? `of ${input.path} ` : ''}to take back. ${whatIsKept}` };
      const state = stateOfFile(entry.path);
      let hash: string | undefined;
      /** It stays, for when the file is another one, but doesn't stand in the way of those before it. */
      const notBack = (error: string): ToolRunOutput => {
        keptEdits.passOver(ctx.sessionId, entry, state, hash);
        const next = keptEdits.next(ctx.sessionId, wanted);
        return { ok: false, output: '', error: next && next.name !== entry.name ? `${error} The next \`undo_edit\` goes on to the edit before it.` : error };
      };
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
        return notBack(err instanceof Error ? err.message : String(err));
      }
      if (!inspected.ok) return notBack(inspected.error);
      rel = relative(inspected.matchedRoot, entry.path);
      const { name, change: noted } = entry;
      if (typeof noted === 'string') {
        keptEdits.forget(ctx.sessionId, entry.path, [name]);
        return {
          ok: false,
          output: '',
          error: noted === 'made'
            ? `File ${rel} did not exist before write; delete manually if desired.`
            : `The last edit of ${rel} can't be taken back, because the file that was there was too large to be read first.`,
        };
      }
      try {
        const found = await readToChange(inspected, rel, 'restore');
        // What was read can belong to a thread afterwards.
        hash = found?.bytes && hashOf(found.bytes);
        const gone = hash === undefined ? 0 : keptEdits.forgetGone(ctx.sessionId, entry.path, hash);
        if (gone > 0) return { ok: true, output: `${rel} is already as it was before its last ${gone === 1 ? 'edit' : `${gone} edits`}`, summary: rel };
        const toTakeBack = await keptEdits.toTakeBack(ctx.sessionId, name, noted, found?.bytes, hash);
        const restored = await restore(rel, toTakeBack, found?.bytes, ctx.signal);
        if (typeof restored === 'string') return notBack(restored);
        const { bytes, isLater, shown } = restored;
        const which = keptEdits.isLast(ctx.sessionId, entry) ? 'the last' : 'an earlier';
        await putFile(ctx, entry.path, { bytes, label: rel, action: 'restore', signal: ctx.signal, found: found?.stat });
        keptEdits.forget(ctx.sessionId, entry.path, [name], bytes);
        return {
          ok: true,
          output: isLater ? `Took back ${which} edit of ${rel} and kept what was changed since` : `Restored previous content of ${rel}`,
          summary: rel,
          shown,
        };
      } catch (err) {
        if (!(err instanceof NotChanged)) throw err;
        return notBack(err.message);
      }
    }),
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
    description: 'Execute a shell command inside the workspace through the OS sandbox (bwrap on Linux, Seatbelt on macOS), unless the user has switched the sandbox off, with 4-level stream shaping. It runs until it is done, however long that takes, unless it is stopped: start what does not end by itself, such as a server or a watcher, with `bg_exec`. It can write to the workspace, the rest of the user\'s folders and the temporary folder, which lasts as long as the session. Keys, sign-ins, the personal Git settings, browser profiles and system folders stay closed: writing there is an error.',
    inputSchema: z.object({
      command: z.string().min(1).describe('Shell command to execute'),
      cwd: z.string().optional().describe('Optional working directory inside workspace'),
      timeoutMs: commandLimit,
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
      verbosity: z.enum(['count_only', 'minimal', 'standard', 'verbose']).optional().describe('Stream output shaping level (default standard)'),
    }),
    describeActivity(input, context) {
      const command = input.command.replace(/\s+/g, ' ').trim();
      return {
        label: `Running ${shortCommand(command)}`,
        detail: command,
        command: input.command,
        temporaryFolders: temporaryFoldersFor(input, context?.sessionId, false),
      };
    },
    async execute(input, ctx) {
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
      // Several can be started at once, and everything else has its turn between two of them.
      await rest();
      if (ctx.signal.aborted) return { ok: false, output: '', error: 'Command cancelled.', summary: 'cancelled' };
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
          longOutput: { shown: MAX_EXEC_OUTPUT_BYTES, folder: folder ? join(folder, 'tmp') : undefined, onBegun: ctx.onOutputBegun },
          gitServers: gitServersFor(input.command, cwd, wsRoots.allRoots),
          ...timeLimit(input.timeoutMs),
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
      const aboutGh = isSandboxed ? aboutGhSignIn(`${res.stdout}\n${res.stderr}`, options?.toolsOf?.(ctx.sessionId)) : undefined;
      const notes = [...(res.newFileNotes ?? []), ...(aboutGh === undefined ? [] : [aboutGh])];
      const warnings = [...(containmentWarning ? [containmentWarning] : []), ...notes];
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
          ...(containmentWarning ? { sandbox_note: containmentWarning } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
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
              ...notes,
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
        // Who asked for it only has to leave it out, unless the decision model keeps the command off the network anyway.
        const words = containment.isolateNetwork ? wordsForRule(input.command) : undefined;
        const allowed = words === undefined ? 'every use of exec' : `commands that start with "${words}"`;
        const netHint = !containment.isolateNetwork ? '' : resolveToolContainment(ctx, {}).isolateNetwork
          ? ` [It ran without the network, because the decision model was sure that it needs none. If that is why it failed, tell the user: it gets the network at the autonomy level High, at any level with a saved rule that allows ${allowed}, or when they approve it online on its card, if one comes.]`
          : ' [It ran without the network, as you asked with isolateNetwork.]';
        return {
          ok: false,
          output: rendered,
          error: res.timedOut
            ? `It was ended because it took longer than timeoutMs (${input.timeoutMs}). Without timeoutMs it runs until it is done, and with \`bg_exec\` beside your other work.${netHint}`
            : `Exited with code ${res.exitCode}${res.outOfMemory ? `. ${OUT_OF_MEMORY}` : ''}${netHint}`,
          summary: `exit ${res.exitCode}${containment.isolateNetwork ? ' (without the network)' : ''}${containmentWarning ? ' (unconfined host)' : ''}`,
        };
      }
      return {
        ok: true,
        output: rendered || '(no output)',
        summary: containmentWarning ? 'exit 0 (unconfined host)' : 'exit 0',
      };
    },
  };

  const webPages = new WebPages();
  const fetchTool: CoreToolDefinition<{ url: string; offset?: number | undefined; raw?: boolean | undefined; timeoutMs?: number | undefined }> = {
    name: 'fetch',
    riskClass: 'network',
    isRepeatable: true,
    description: 'Fetch the text of a page or another text from a public HTTP/HTTPS URL. Long ones come in pieces (SSRF-protected, marks session exposed).',
    inputSchema: z.object({
      url: z.string().url().describe('Public HTTP or HTTPS URL'),
      offset: z.number().int().nonnegative().optional().describe('Leave out this many characters of the text, to go on with a long one'),
      raw: z.boolean().optional().describe('Give the HTML of a page as it is, not its text'),
      timeoutMs: z.number().int().positive().max(2_147_483_647).optional()
        .describe('Stop after this many milliseconds with what has come. Without it the request waits for as long as the connection stands or until the user stops it'),
    }),
    describeActivity(input) {
      return { label: `Fetching ${input.url}`, detail: input.url };
    },
    async execute(input, ctx) {
      const limit = input.timeoutMs === undefined ? undefined : AbortSignal.timeout(input.timeoutMs);
      const signal = limit ? AbortSignal.any([ctx.signal, limit]) : ctx.signal;
      const progress = ctx.onProgress && paceProgress(ctx.onProgress);
      const onRead = (url: string, text: string): void => {
        const { origin } = new URL(url);
        ctx.exposure?.record(ctx.sessionId, 'web', origin);
        ctx.taintLedger?.recordRead(ctx.sessionId, 'web', origin, text);
      };
      let answered: string | undefined;
      try {
        return await webPages.show(input, ctx.sessionId, {
          get: () => openSafePublic(input.url, { signal, fetchImpl, dnsLookupFn, isOpenEnded: true, isPacked: true, onAnswer: (url) => { answered = url; } }),
          limit,
          stop: ctx.signal,
          progress,
          onRead,
        });
      } catch (err) {
        // It can name the address that a server has led to.
        if (answered) onRead(answered, err instanceof Error ? err.message : String(err));
        if (limit?.aborted && !ctx.signal.aborted) return { ok: false, output: '', error: `No answer from ${new URL(input.url).origin} within ${(input.timeoutMs ?? 0) / 1000} s.` };
        throw err;
      } finally {
        progress?.end();
      }
    },
  };

  const searchCache = new Map<string, { readonly output: string; readonly summary: string; readonly origin: string; readonly expiresAt: number }>();
  const SEARCH_CACHE_TTL_MS = 5 * 60_000;

  const webSearchTool: CoreToolDefinition<{ query: string; maxResults?: number | undefined }> = {
    name: 'web_search',
    riskClass: 'network',
    isRepeatable: true,
    description: 'Search the web using configured Brave, Tavily, Exa, Firecrawl, Perplexity, SearXNG, or DuckDuckGo search (cached 5m, marks session exposed).',
    inputSchema: z.object({
      query: z.string().trim().min(1).describe('Search query'),
      maxResults: z.number().int().min(1).max(15).optional(),
    }),
    describeActivity(input) {
      return { label: `Searching web: ${firstChars(input.query, 64)}`, detail: input.query };
    },
    async execute(input, ctx) {
      const limit = input.maxResults ?? 6;
      const { kind, service } = searchServiceFor(lookupSecret, input.query, limit);
      const cacheKey = `${kind}::${input.query.toLowerCase()}::${limit}`;
      const cached = searchCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        ctx.exposure?.record(ctx.sessionId, 'web-search', cached.origin);
        ctx.taintLedger?.recordRead(ctx.sessionId, 'web-search', cached.origin, cached.output);
        return { ok: true, output: cached.output, summary: `${cached.summary} (cached)` };
      }
      let origin: string | undefined;
      const noteRead = (text: string): void => { if (origin !== undefined) ctx.taintLedger?.recordRead(ctx.sessionId, 'web-search', origin, text); };
      try {
        const { text, summary } = await searchWeb(service, {
          signal: ctx.signal,
          fetchImpl,
          dnsLookupFn,
          onServer: (from) => {
            origin = from;
            ctx.exposure?.record(ctx.sessionId, 'web-search', from);
          },
        });
        noteRead(text);
        if (origin !== undefined && text.length <= MAX_KEPT_SEARCH_CHARS) {
          if (searchCache.size >= 64) {
            const oldest = searchCache.keys().next().value;
            if (oldest !== undefined) searchCache.delete(oldest);
          }
          searchCache.set(cacheKey, { origin, output: text, summary, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });
        }
        return { ok: true, output: text, summary };
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        const error = err instanceof Error ? err.message : String(err);
        // It can hold the reason that the service gives itself.
        noteRead(error);
        return { ok: false, output: '', error };
      }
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
      })).optional().describe('The whole checklist, needed for action="set". An empty list empties it'),
    }),
    describeActivity(input) {
      return input.action === 'set' ? { label: 'Updating the plan', amongOthers: 'alone' } : { label: 'Reading the plan' };
    },
    async execute(input, ctx) {
      if (input.action === 'set') {
        if (input.items === undefined) {
          return { ok: false, output: '', error: 'Nothing was changed: `items` is missing, which "set" needs. Pass the whole checklist, or an empty list to empty it.' };
        }
        const items: TodoItem[] = input.items.map((it, idx) => ({
          id: it.id?.trim() || `t_${idx + 1}`,
          text: it.text.trim(),
          status: it.status,
        }));
        memory.keep(ctx.sessionId, 'plan', [{ name: 'items', value: items.length > 0 ? JSON.stringify(items) : undefined }]);
      }
      const list = JSON.parse(memory.list(ctx.sessionId, 'plan')[0]?.value ?? '[]') as readonly TodoItem[];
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
      content: z.string().optional().describe('The whole text, needed for action="write". An empty text makes the file empty'),
    }),
    describeActivity(input) {
      const label = input.action === 'list' ? 'Listing the artifacts' : `${input.action === 'write' ? 'Writing' : 'Reading'} the artifact ${input.name ?? ''}`.trimEnd();
      return { label, detail: input.name };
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
          return { ok: false, output: '', error: `Artifact "${safeName}" is not a regular file.` };
        }
        const artRead = await readRegularFileNoFollowBounded(inspected, MAX_TEXT_READ_BYTES, safeName, 'read');
        if (artRead.ok) return { ok: true, output: artRead.bytes.toString('utf8'), summary: safeName };
        if (artRead.reason !== 'too-large') return { ok: false, output: '', error: artRead.error };
        const { sizeBytes, whole } = largeFile({ file: inspected.realPath }, rangeOf({ path: safeName }), ctx.signal);
        if (!hasRoomForText(sizeBytes)) {
          const error = `Artifact "${safeName}" has ${fileSizeText(sizeBytes)}, and there is no room for that in memory. Read it in parts with \`read\`, as "${artifactRel}".`;
          return { ok: false, output: '', error };
        }
        return { ok: true, output: (await whole()).toString('utf8'), summary: safeName };
      }
      if (input.content === undefined) {
        return { ok: false, output: '', error: `Nothing was written to "${safeName}": \`content\` is missing, which "write" needs. Pass the whole text, or an empty one to make the file empty.` };
      }
      try {
        resolveMultiWorkspaceTarget(ctx, artifactRel, { requireWritable: true, actionLabel: 'write' });
      } catch (err) {
        return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
      }
      try {
        await putFile(ctx, artifactRel, {
          bytes: Buffer.from(input.content), label: safeName, action: 'overwrite', signal: ctx.signal, found: undefined, isAnyway: true,
        });
      } catch (err) {
        if (!(err instanceof NotChanged)) throw err;
        return { ok: false, output: '', error: err.message };
      }
      return { ok: true, output: `Saved artifact .goodvibes-artifacts/${safeName}`, summary: safeName };
    },
  };

  const endedBeside = (callId: string): string => `${callId} is over already. Its result is in the conversation, or comes with your next step.`;

  const bgExecTool: CoreToolDefinition<{
    action: 'start' | 'list' | 'output' | 'stop';
    command?: string | undefined;
    id?: string | undefined;
    requireSandbox?: boolean | undefined;
    isolateNetwork?: boolean | undefined;
  }> = {
    name: 'bg_exec',
    riskClass: 'exec',
    description: 'Start, list, read output of, or stop background workspace processes (dev servers, watchers, long builds). They can write where exec can. It also lists, reads and stops the calls of yours that go on while you answer the user.',
    inputSchema: z.object({
      action: z.enum(['start', 'list', 'output', 'stop']),
      command: z.string().optional().describe('Shell command when action="start"'),
      id: z.string().optional().describe('ID of the background process or of the call for action="output" or "stop"'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
    }),
    describeActivity(input, context) {
      return {
        label: input.action === 'start' ? `Starting background: ${shortCommand((input.command ?? '').replace(/\s+/g, ' ').trim())}` : `Background process: ${input.action}`,
        ...(input.command ? { command: input.command } : {}),
        temporaryFolders: temporaryFoldersFor(input, context?.sessionId, true),
      };
    },
    isAboutOwnCall: ({ action, id }, calls) => (action === 'output' || action === 'stop') && id !== undefined && calls.knows(id),
    async execute(input, ctx) {
      if (input.action === 'list') {
        const owned = [...bgProcesses.values()].filter((p) => p.sessionId === ctx.sessionId);
        const lines = owned.map((p) => {
          const state = p.exitCode === null ? (p.stopping ? 'stopping' : 'running') : stateOfEnded(p);
          return `${p.id} [${state}] ${p.command}`;
        });
        for (const { callId, toolName, label, startedAt } of ctx.callsBeside?.list() ?? []) {
          lines.push(`${callId} [running for ${Math.round((Date.now() - startedAt) / 1000)} s] ${toolName}: ${label}`);
        }
        return { ok: true, output: lines.join('\n') || '(no background processes)', summary: `${lines.length} processes` };
      }
      if (input.action === 'output') {
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        const soFar = input.id ? ctx.callsBeside?.progress(input.id, MAX_EXEC_OUTPUT_BYTES) : undefined;
        if (soFar !== undefined) return { ok: true, output: soFar || '(no output yet)', summary: 'running' };
        if (input.id && ctx.callsBeside?.knows(input.id)) return { ok: true, output: endedBeside(input.id), summary: 'over' };
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        // What the process says it has written has to be there for the next tool.
        carryOverNewFiles();
        if (rec.exitCode !== null) {
          rec.isRead = true;
          return { ok: true, output: outputOfEnded(rec) || '(no output)', summary: stateOfEnded(rec) };
        }
        await rec.output.settled();
        return { ok: true, output: rec.output.text() || '(no output yet)', summary: rec.stopping ? 'stopping' : 'running' };
      }
      if (input.action === 'stop') {
        if (input.id && ctx.callsBeside?.stop(input.id)) return { ok: true, output: `Stopping ${input.id}`, summary: input.id };
        if (input.id && ctx.callsBeside?.knows(input.id)) return { ok: true, output: endedBeside(input.id), summary: 'over' };
        const rec = input.id ? bgProcesses.get(input.id) : undefined;
        if (!rec || rec.sessionId !== ctx.sessionId) return { ok: false, output: '', error: `Unknown background process: ${input.id ?? ''}` };
        if (rec.exitCode !== null) {
          const unread = rec.isRead ? '' : outputOfEnded(rec);
          sessionState.forgetEnded(rec);
          const isOver = `${rec.id} is over already (${stateOfEnded(rec)}), and no longer in the list.`;
          return { ok: true, output: unread ? `${isOver} This is what it had put out:\n${unread}` : isOver, summary: rec.id };
        }
        // Its whole group, and with SIGKILL when that isn't enough.
        terminateBgProcess(rec);
        return { ok: true, output: `Stopping background process ${rec.id}`, summary: rec.id };
      }
      const cmd = input.command?.trim();
      if (!cmd) return { ok: false, output: '', error: 'command is required when action="start"' };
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
      const servers = containment.useSandbox && !containment.isolateNetwork ? await openGitServers(gitServersFor(cmd, safeCwd, wsRoots.allRoots)) : undefined;
      // Many can be started at once, and everything else has its turn between two of them.
      await rest();
      const cancelled = { ok: false, output: '', error: 'Command cancelled.', summary: 'cancelled' };
      if (ctx.signal.aborted) {
        servers?.end();
        return cancelled;
      }
      const id = `bg_${randomUUID().slice(0, 8)}`;
      const folder = sessionState.folderOf(ctx.sessionId);
      const privateTmpDir = folder ? join(folder, 'tmp') : undefined;
      const tell = options?.whoWatches?.();
      let release: (() => readonly string[]) | undefined;
      let hearPushes: ReturnType<typeof listenForPushes>;
      let wrapped: ReturnType<typeof wrapContainedCommand>;
      let hasRunOut: ReturnType<typeof watchMemory>;
      let mark: ProgramMark;
      let started: WithOutputs<BackgroundProcessRecord['proc']>;
      try {
        wrapped = await afterAskingGit(() => wrapContainedCommand(resolveShellCommandArgv(cmd), {
          cwd: safeCwd,
          isCheckedCwd: true,
          namedCwd: ctx.workspaceRoot,
          useBubblewrap: containment.useSandbox,
          ...(bgBinds.extraRwBinds.length > 0 ? { extraRwBinds: bgBinds.extraRwBinds } : {}),
          ...(bgBinds.extraRoBinds.length > 0 ? { extraRoBinds: bgBinds.extraRoBinds } : {}),
          ...(bgBinds.readOnlyCwd ? { readOnlyCwd: true } : {}),
          ...(containment.requireBoundary ? { boundary: 'required' as const } : {}),
          ...(containment.isolateNetwork ? { isolateNetwork: true } : {}),
          ...(folder ? { sessionFolder: folder, privateTmpDir } : {}),
          serversFolder: servers?.folder,
          isDetached: true,
        }), ctx.signal);
        release = wrapped.release;
        if (ctx.signal.aborted) {
          release?.();
          servers?.end();
          return cancelled;
        }
        // With bwrap the folder of the session is `/tmp`.
        const tmp = wrapped.sandboxedWithBwrap ? '/tmp' : folder ? temporaryPath(folder) : tmpdir();
        const commandEnv = buildSanitizedEnv(env, { ...sshAgentFor(wrapped.containmentStatus, env), TMPDIR: tmp, TEMP: tmp, TMP: tmp });
        hearPushes = tell && listenForPushes(wrapped, folder, commandEnv);
        servers?.addTo(commandEnv, wrapped);
        hasRunOut = watchMemory();
        mark = markForCommand(wrapped);
        const isInSandbox = wrapped.containmentStatus === 'active';
        started = startWithOutputs((stdout, stderr) => startIn(safeCwd, () => startExpendable(() => startMarked(mark, isInSandbox, (descriptors) => Bun.spawn([...wrapped.cmd], {
          cwd: safeCwd,
          env: { ...commandEnv, ...mark },
          stdio: ['ignore', stdout, stderr, ...descriptors],
          detached: true,
        })))));
      } catch (err) {
        release?.();
        void hearPushes?.();
        servers?.end();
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
      const { proc } = started;
      const streamAbort = new AbortController();
      const place = privateTmpDir === undefined ? undefined : { folder: privateTmpDir, shownAs: wrapped.sandboxedWithBwrap ? '/tmp' : privateTmpDir };
      const output = new JoinedOutput(MAX_BACKGROUND_OUTPUT_BYTES, place);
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
        isForgotten: false,
        sandboxedWithBwrap: wrapped.sandboxedWithBwrap,
        processesAbove: wrapped.processesAbove,
        mark,
      };
      bgProcesses.set(id, rec);
      activeBgProcessesGlobal.add(rec);
      // What it leaves running can hold its outputs open for days, and the command would be listed as running for as long. But of
      // one that was told to end, what it has started may still finish something: `endCommand` says when that is over.
      const endedByItself = proc.exited.then(() => (rec.stopping ? new Promise<void>(() => {}) : undefined));
      const pump = async (stream: ReadableStream<Uint8Array>, index: number): Promise<RestOfStream | undefined> => {
        const left = await readPieces(stream, (piece) => output.addFrom(index, piece), streamAbort.signal, undefined, endedByItself);
        await output.endOf(index);
        return left;
      };
      const drainPromise = Promise.all([started.stdout, started.stderr].map(pump));
      void proc.exited.then(async (code) => {
        hasFinished(mark);
        servers?.end();
        // Many can end at the same moment.
        if (!rec.stopping) await rest();
        const notes = [...(code !== 0 && hasRunOut() ? [OUT_OF_MEMORY] : []), ...((await wrapped.releaseInSteps?.()) ?? [])];
        if (tell) {
          const { sessionId, command: text, cwd: started, startedAt } = rec;
          void Promise.resolve(hearPushes?.()).then((pushes) => tell({ sessionId, text, folder: started, startedAt, isDone: code === 0, isBackground: true, pushes }));
        }
        const left = (await drainPromise).filter((one) => one !== undefined);
        if (left.length > 0) notes.push(await readOn(left, place));
        const said = output.text();
        const aboutGh = wrapped.containmentStatus === 'active' ? aboutGhSignIn(said, options?.toolsOf?.(rec.sessionId)) : undefined;
        notes.push(...(wrapped.explain?.(said) ?? []), ...(servers?.notes(said) ?? []), ...(aboutGh === undefined ? [] : [aboutGh]));
        if (notes.length > 0) {
          void output.add(Buffer.from(`${said === '' || said.endsWith('\n') ? '' : '\n'}${notes.join('\n')}\n`));
        }
        await output.finish();
        activeBgProcessesGlobal.delete(rec);
        if (rec.isForgotten) bgProcesses.delete(rec.id);
        else sessionState.keepEnded(rec, code, output.text());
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

  const delegateInput = {
    title: z.string().trim().min(1).max(120).describe('Short descriptive role or task title for the subagent'),
    prompt: z.string().trim().min(1).describe('Full instructions for the child subagent'),
    driverId: z.string().optional().describe('What answers as the subagent: native (GoodVibes itself), claude-code, codex, opencode, muse, acp or antigravity. It can be another one than yours'),
    model: z.string().optional().describe('The model of the subagent, which can be of another provider than yours; `agent_models` lists those there are. '
      + 'Without it: the first of those the user has chosen for agents, or else the default model of the computer it runs on'),
  };
  const DELEGATES = 'Spawn an isolated child subagent session in the Fleet tree to run a parallel or specialized task (with optional remote cluster placement). '
    + 'It works in the same folder as you. While another agent is at work there, it gets a copy of the project with the files as they are now, and the answer says so: what it does comes into the project with `delegate_bring`.';
  /** With the models the user has chosen for agents, as they are when it is read. */
  const withModels = (about: string): string => [about, options?.modelsForAgents?.()].filter(Boolean).join('\n');
  const delegateTool: CoreToolDefinition<{
    title: string;
    prompt: string;
    driverId?: string | undefined;
    model?: string | undefined;
    targetNodeId?: string | undefined;
    requiredCapabilities?: readonly string[] | undefined;
    fallbackLocal?: boolean | undefined;
    project?: string | undefined;
    item?: string | undefined;
  }> = {
    name: 'delegate',
    riskClass: 'exec',
    get description() { return withModels(DELEGATES); },
    inputSchema: z.object({
      ...delegateInput,
      targetNodeId: z.string().trim().min(1).max(128).optional().describe('Optional name or id of another machine of the user\'s group that is to do it'),
      requiredCapabilities: z.array(z.string().trim().min(1).max(64)).max(32).optional().describe('Optional required cluster worker capabilities'),
      fallbackLocal: z.boolean().optional().describe('Whether to fall back to local execution when no matching remote node is available'),
    }),
    forSession: (sessionId) => {
      const as = options?.handsOffAs?.(sessionId);
      return as && { ...delegateAnywhere[as], description: withModels(delegateAnywhere[as].description) };
    },
    describeActivity(input) {
      const program = [input.driverId, input.model].filter(Boolean).join(' ');
      const place = [program, input.targetNodeId && `@ ${input.targetNodeId}`].filter(Boolean).join(' ');
      const detail = [input.project, place].filter(Boolean).join(', ');
      return { label: startsAgentLabel(input.title), ...(detail ? { detail } : {}) };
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
        folder: ctx.workspaceRoot,
        title: input.title,
        prompt: input.prompt,
        ...(input.driverId ? { driverId: input.driverId } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.targetNodeId ? { targetNodeId: input.targetNodeId } : {}),
        ...(placement ? { placement } : {}),
        ...(input.project ? { project: input.project } : {}),
        ...(input.item ? { item: input.item } : {}),
        signal: ctx.signal,
      });
      return { ok: true, output: 'notYet' in res ? res.notYet : agentBegun(res), summary: res.summary };
    },
  };
  /** For the assistant and its agents, which name a project and leave it to GoodVibes to find the machine. */
  const handingOff = (folder: string, more: z.ZodRawShape = {}): typeof delegateTool => ({
    ...delegateTool,
    description: 'Have an agent work on something beside you, in any project of the user, on the machine that has it. Of several machines it takes one that is on, and says so when another one has work that this one lacks. '
      + 'When the only ones that have it are off, GoodVibes turns one on where that can be done, and the work begins by itself once it is on.',
    inputSchema: z.object({
      ...delegateInput,
      project: z.string().trim().min(1).optional().describe(`The project it is in, as the user calls it. Without it the agent works in ${folder}`),
      ...more,
      targetNodeId: z.string().trim().min(1).max(128).optional().describe('The machine that is to do it, by its name. Only when it has to be that one'),
    }),
  });
  const delegateAnywhere: Readonly<Record<'assistant' | 'agent', typeof delegateTool>> = {
    assistant: handingOff('your own folder', { item: z.string().trim().min(1).optional().describe('The ID of the entry of your list it is about') }),
    agent: handingOff('the same project as you'),
  };

  const delegateWaitTool: CoreToolDefinition<{ childSessionId: string; timeoutMs?: number | undefined }> = {
    name: 'delegate_wait',
    riskClass: 'read',
    description: 'Wait for a delegated child subagent session to finish and return its final assistant response.',
    inputSchema: z.object({
      childSessionId: z.string().trim().min(1).describe('Session ID returned by the delegate tool'),
      timeoutMs: z.number().int().positive().optional().describe('Stop waiting after this many milliseconds; the subagent goes on. Without it the call waits until the subagent is done'),
    }),
    describeActivity(input) {
      return { label: waitsForAgentLabel(options?.titleOfAgent?.(input.childSessionId)), amongOthers: 'waits' };
    },
    async execute(input, ctx) {
      if (!options?.onDelegateWait) {
        return { ok: false, output: '', error: 'Subagent result waiting is not wired in this runtime.' };
      }
      const res = await options.onDelegateWait({
        parentSessionId: ctx.sessionId,
        childSessionId: input.childSessionId,
        ...timeLimit(input.timeoutMs),
        signal: ctx.signal,
      });
      return {
        // Nothing has failed when the agent isn't done in the time given. The model reads in the output that it goes on.
        ok: res.status !== 'failed',
        output: agentAnswer(res, input.timeoutMs),
        ...(res.status === 'failed' ? { error: 'The agent failed.' } : {}),
        ...(res.status === NOT_WAITED_FOR ? { summary: WAIT_IS_OVER, hasOnlyWaited: true } : {}),
      };
    },
  };

  const delegateManageTool = (manage: (req: DelegateManageRequest) => Promise<string>): CoreToolDefinition<Omit<DelegateManageRequest, 'parentSessionId'>> => ({
    name: 'delegate_manage',
    riskClass: 'read',
    description: 'Look after the agents you have started: `list` says what each of them is doing, `look` shows the steps and the words of one, `tell` gives one a message, and `stop` ends its work. '
      + 'An agent at work takes the message in and goes on, and one that has ended goes on with it. When the user says something about work that an agent is at, tell that agent instead of starting the work anew.',
    inputSchema: z.object({
      action: z.enum(['list', 'look', 'tell', 'stop']),
      childSessionId: z.string().trim().min(1).optional().describe('Session ID returned by the delegate tool, for everything but `list`'),
      message: z.string().trim().min(1).optional().describe('What the agent is told, for `tell`. It knows nothing of your conversation with the user, so say all it needs'),
    }),
    describeActivity: ({ action, childSessionId, message }) => ({
      label: managesAgentLabel(action, childSessionId === undefined ? undefined : options?.titleOfAgent?.(childSessionId)),
      ...(action === 'tell' && message ? { detail: message } : {}),
    }),
    execute: async (input, ctx) => ({ ok: true, output: await manage({ ...input, parentSessionId: ctx.sessionId }) }),
  });

  const delegateBringTool = (bring: (req: DelegateBringRequest) => Promise<string>): CoreToolDefinition<Omit<DelegateBringRequest, 'parentSessionId'>> => ({
    name: 'delegate_bring',
    riskClass: 'write',
    description: 'Bring what an agent has changed in its copy of the project into the project\'s folder, as changes that are not committed. Only for agents that `delegate` says have a copy. '
      + 'What was changed in the project meanwhile stays. When both have changed the same place, nothing is brought in and the files are named.',
    inputSchema: z.object({
      childSessionId: z.string().trim().min(1).describe('Session ID returned by the delegate tool'),
      conflicts: z.enum(['project', 'agent']).optional().describe('Whose files count where both have changed the same place. Only after the files were named and you have looked at them'),
    }),
    describeActivity: ({ childSessionId, conflicts }) => ({
      label: managesAgentLabel('bring', options?.titleOfAgent?.(childSessionId)),
      ...(conflicts === undefined ? {} : { detail: conflicts === 'project' ? 'The files of the project count where both have changed the same' : 'The files of the agent count where both have changed the same' }),
    }),
    execute: async (input, ctx) => ({ ok: true, output: await bring({ ...input, parentSessionId: ctx.sessionId }) }),
  });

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
    createGlobTool() as CoreToolDefinition,
    createGrepTool(env) as CoreToolDefinition,
    fetchTool as CoreToolDefinition,
    webSearchTool as CoreToolDefinition,
    createRepoMapTool() as CoreToolDefinition,
    todoTool as CoreToolDefinition,
    artifactsTool as CoreToolDefinition,
    bgExecTool as CoreToolDefinition,
    replTool,
    delegateTool as CoreToolDefinition,
    delegateWaitTool as CoreToolDefinition,
    ...(options?.onDelegateManage ? [delegateManageTool(options.onDelegateManage) as CoreToolDefinition] : []),
    ...(options?.onDelegateBring ? [delegateBringTool(options.onDelegateBring) as CoreToolDefinition] : []),
  ];
  if (options?.secretPrompts) {
    coreTools.push(createRequestUserSecretTool(options.secretPrompts) as CoreToolDefinition);
  }
  return coreTools;
}

export class ToolRegistry {
  private readonly tools = new Map<string, CoreToolDefinition>();
  /** For the tools of modules that open files. */
  sessionFiles: SessionFiles | undefined;
  /** What the next conversation that goes on has to say of the files the tools change. */
  notes: string[] = [];

  /**
   * `projectOf` tells the folder of a session's project, for tools that belong to one, `folderOf` that of the session
   * itself, where long answers are kept and its commands have their `/tmp`.
   */
  constructor(
    private readonly projectOf?: (sessionId: string) => string | undefined,
    private readonly folderOf?: (sessionId: string) => string | undefined,
  ) {}

  /** What the model gets of a tool's answer: of one longer than `shown` characters the beginning, the end, and where the rest is. */
  async answerForModel(answer: string, shown: number, sessionId: string): Promise<string> {
    return answer.length <= shown ? answer : answerForModel(answer, shown, this.folderOf?.(sessionId));
  }

  /** The same for one that comes piece by piece, with `shown` in bytes. */
  longAnswer(shown: number, sessionId: string): LongAnswer {
    return new LongAnswer(shown, this.folderOf?.(sessionId));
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
      ...(reg.isRepeatable ? { isRepeatable: true } : {}),
      ...(reg.writesPath ? { writesPath: true } : {}),
      ...(reg.whyWithheld ? { whyWithheld: reg.whyWithheld } : {}),
      hostOf: reg.hostOf,
      needsUser: reg.needsUser,
      actsOn: reg.actsOn,
      describeActivity: (input, { sessionId, workspaceRoot, ...actCtx } = {}) => {
        const path = reg.writesPath ? (input as { readonly path?: unknown }).path : undefined;
        const findFile = (name: string): FoundFile | undefined => (sessionId === undefined || workspaceRoot === undefined ? undefined
          : findForTool({ sessionId, workspaceRoot, ...this.sessionFiles?.contextOf(sessionId) }, name, this.folderOf?.(sessionId), this.sessionFiles));
        return {
          label: reg.activityLabel ? reg.activityLabel(input, findFile) : `Running ${reg.name}`,
          ...(typeof path === 'string' ? { detail: path, targetPaths: [path], lookAhead: lookAtPath(path, { ...actCtx, workspaceRoot }) } : {}),
          ...(reg.waitsForOthers?.(input) ? { amongOthers: 'alone' } : {}),
        };
      },
      execute: async (input, ctx) => {
        const res = await reg.execute(input, {
          cwd: ctx.workspaceRoot,
          workspaceRoot: ctx.workspaceRoot,
          sessionId: ctx.sessionId,
          signal: ctx.signal,
          confirmedByUser: ctx.confirmedByUser,
          onProgress: ctx.onProgress,
          openFile: (path) => openForTool(ctx, path, this.folderOf?.(ctx.sessionId), this.sessionFiles),
          ...(reg.writesPath ? { saveFile: (path: string, bytes: Uint8Array) => writeNewFile(ctx, path, bytes) } : {}),
          keepFile: this.sessionFiles && ((name, path) => this.sessionFiles!.keep(ctx.sessionId, name, path)),
        });
        return {
          ok: !res.isError,
          output: res.output,
          ...(res.files && res.files.length > 0 ? { files: res.files } : {}),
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
    if (sessionId === undefined || !tool) return tool;
    if (tool.isForPagesOnly) return undefined;
    if (tool.project !== undefined && tool.project !== this.projectOf?.(sessionId)) return undefined;
    return tool.forSession?.(sessionId) ?? tool;
  }

  /** With a session, only the tools that session gets. */
  list(sessionId?: string): CoreToolDefinition[] {
    const known = [...this.tools.values()];
    if (sessionId === undefined) return known;
    const all = known.filter((tool) => !tool.isForPagesOnly && tool.whyWithheld?.(sessionId) === undefined)
      .map((tool) => tool.forSession?.(sessionId) ?? tool);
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
      /** The session that makes the call, for a tool that takes something else there. */
      readonly sessionId?: string | undefined;
    },
  ): Promise<AutoRepairResult> {
    const known = this.tools.get(name);
    const tool = (options?.sessionId !== undefined ? known?.forSession?.(options.sessionId) : undefined) ?? known;
    if (!tool) return { args: rawArgs, repairs: [], warnings: [], unknownParamHints: [] };
    const repaired = await repairToolCall(name, rawArgs, getToolJsonSchema(tool), options);
    await tool.beforeJudging?.(repaired.args, options?.signal).catch(() => { /* the call itself says what is wrong */ });
    return repaired;
  }
}

export function getToolJsonSchema(tool: CoreToolDefinition): JsonSchemaObject {
  return tool.rawJsonSchema ?? zodToJsonSchema(tool.inputSchema);
}
