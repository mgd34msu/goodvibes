/**
 * Unified approval routing for hosted CLI harnesses across Claude Code
 * (`canUseTool`), Codex CLI (`item/* /requestApproval`), and ACP
 * (`session/request_permission`).
 *
 * Two clear modes:
 * - `'interactive'`: follows GoodVibes's active permission mode (`ask-me`,
 *   `jev-decides`, `yolo`, `just-vibes`, `plan`).
 * - `'autonomous'`: for background Fleet workers; uses Jev/policy evaluation
 *   only and never blocks waiting for a human. Fails closed if no autonomous
 *   evaluator is configured.
 */
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_NEVER_CAPABILITY_IDS } from '../control-plane/method-risk.js';
import { reachesProductPastGate } from '../gate/classify.js';
import { callShellTexts, neverRunMatchIn, parseNeverRunPattern, type NeverRunPattern } from '../gate/never-run.js';
import type { ProductReachProbe } from '../gate/product-commands.js';
import { productHomeDirectories, productReachProbe } from '../permissions/manager-facts.js';
import type { UserPermissionRuleAccess } from '../runtime/permissions/permission-composition.js';
import { extractPathArgs } from '../runtime/permissions/rules/path-scope.js';
import { turnInputParty } from '../security/turn-input-party.js';
import type { PermissionCategory, ToolDefinition, ToolSideEffect } from '../types/tools.js';
import type {
  HostedHarnessApprovalDecision,
  HostedHarnessApprovalHandler,
  HostedHarnessApprovalKind,
  HostedHarnessApprovalMode,
  HostedHarnessApprovalRequest,
  HostedHarnessPermissionMode,
} from './types.js';

export type HostedHarnessJevOutcome =
  | { readonly action: 'allow'; readonly reason?: string | undefined; readonly scope?: 'once' | 'session' | undefined }
  | { readonly action: 'deny'; readonly reason: string }
  | { readonly action: 'ask'; readonly reason?: string | undefined };

export interface HostedHarnessApprovalRouterOptions {
  readonly mode: HostedHarnessApprovalMode;
  readonly getPermissionMode?: (() => HostedHarnessPermissionMode) | undefined;
  /** Interactive user confirmation callback (used in `ask-me`, and `jev-decides` when Jev defers). */
  readonly askUser?: HostedHarnessApprovalHandler | undefined;
  /** Jev / autonomous policy evaluator (used in `jev-decides`, `just-vibes`, and `autonomous` mode). */
  readonly evaluateAutonomous?: ((
    request: HostedHarnessApprovalRequest,
    signal: AbortSignal,
  ) => Promise<HostedHarnessJevOutcome>) | undefined;
  /** Optional hard policy check applied first across every mode, including `yolo` and `just-vibes` (e.g. never-run rules). */
  readonly checkPolicyDeny?: ((request: HostedHarnessApprovalRequest) => string | undefined) | undefined;
}

const READ_ONLY_FS_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'glob',
  'grep',
  'ls',
  'list_dir',
  'list_directory',
  'listdir',
  'search',
  'find',
  'find_files',
  'find_by_name',
  'grep_search',
  'ripgrep',
  'rg',
  'view_file',
]);

const READ_ONLY_TOOL_NAMES = new Set([
  ...READ_ONLY_FS_TOOL_NAMES,
  'web_search',
  'websearch',
]);

const RECURSIVE_SEARCH_TOOL_NAMES = new Set([
  'glob',
  'grep',
  'ls',
  'list_dir',
  'list_directory',
  'listdir',
  'search',
  'find',
  'find_files',
  'find_by_name',
  'grep_search',
  'ripgrep',
  'rg',
]);

const CONTENT_REGEX_TOOL_NAMES = new Set([
  'grep',
  'grep_search',
  'ripgrep',
  'rg',
  'search',
]);

const RECURSIVE_SEARCH_TITLE_PATTERN = /\b(?:glob|grep|search|find|find_files|find_by_name|ls|list_dir|list_directory|ripgrep|rg)\b/i;

const BUILTIN_HARNESS_TOOL_PREFIXES: ReadonlySet<string> = new Set([
  'claude',
  'claude-code',
  'codex',
  'opencode',
  'acp',
]);

function normalizedHarnessToolName(toolName: string, harnessId?: string): string {
  const trimmed = toolName.trim().toLowerCase();
  const colon = trimmed.indexOf(':');
  if (colon < 0) return trimmed;
  const prefix = trimmed.slice(0, colon);
  if (
    BUILTIN_HARNESS_TOOL_PREFIXES.has(prefix)
    || (harnessId !== undefined && prefix === harnessId.trim().toLowerCase())
  ) {
    return trimmed.slice(colon + 1);
  }
  return trimmed;
}

function normalizedAcpKind(request: HostedHarnessApprovalRequest): string | undefined {
  const raw = request.acpKind;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function effectiveApprovalKind(request: HostedHarnessApprovalRequest): HostedHarnessApprovalKind {
  if (request.kind !== 'tool') return request.kind;
  const acpKind = normalizedAcpKind(request);
  if (acpKind === 'execute') return 'command';
  if (acpKind === 'edit' || acpKind === 'delete' || acpKind === 'move') return 'file-change';
  return request.kind;
}

function isLikelyReadOnlyRequest(request: HostedHarnessApprovalRequest): boolean {
  const kind = effectiveApprovalKind(request);
  if (kind === 'command' || kind === 'file-change' || kind === 'permissions') {
    return false;
  }
  const acpKind = normalizedAcpKind(request);
  if (acpKind !== undefined) return acpKind === 'read' || acpKind === 'search';
  return READ_ONLY_TOOL_NAMES.has(normalizedHarnessToolName(request.toolName, request.harnessId));
}

function isLikelyReadOnlyFsRequest(request: HostedHarnessApprovalRequest): boolean {
  const kind = effectiveApprovalKind(request);
  if (kind === 'command' || kind === 'file-change' || kind === 'permissions') {
    return false;
  }
  const acpKind = normalizedAcpKind(request);
  if (acpKind !== undefined) return acpKind === 'read' || acpKind === 'search';
  return READ_ONLY_FS_TOOL_NAMES.has(normalizedHarnessToolName(request.toolName, request.harnessId));
}

function isRecursiveSearchTool(request: HostedHarnessApprovalRequest): boolean {
  if (effectiveApprovalKind(request) === 'command') return false;
  if (normalizedAcpKind(request) === 'search') return true;
  const normalized = normalizedHarnessToolName(request.toolName, request.harnessId);
  return RECURSIVE_SEARCH_TOOL_NAMES.has(normalized) || RECURSIVE_SEARCH_TITLE_PATTERN.test(request.toolName);
}

const HARNESS_SCALAR_PATH_KEYS: readonly string[] = [
  'path',
  'file',
  'target',
  'file_path',
  'filePath',
  'filepath',
  'notebook_path',
  'notebookPath',
  'grantRoot',
  'target_path',
  'targetPath',
  'destination',
  'dest',
  'source',
  'src',
  'from',
  'to',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'directory',
  'dir',
  'root',
  'cwd',
  'working_dir',
  'basePath',
  'base_path',
  'search_path',
  'searchPath',
  'folder',
  'glob',
  'uri',
  'fileUri',
  'file_uri',
  'pattern',
];

const HARNESS_NESTED_PATH_KEYS: readonly string[] = [
  'path',
  'file',
  'target',
  'file_path',
  'filePath',
  'filepath',
  'notebook_path',
  'notebookPath',
  'target_path',
  'targetPath',
  'destination',
  'dest',
  'source',
  'src',
  'from',
  'to',
  'old_path',
  'new_path',
  'oldPath',
  'newPath',
  'uri',
  'fileUri',
  'file_uri',
];

function decodeFileUriStrict(raw: string): string | null {
  if (/^file:\/\//i.test(raw)) {
    try {
      return fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  return raw;
}

function normalizeUriPath(raw: string): string {
  const decoded = decodeFileUriStrict(raw);
  // Keep malformed/remote `file://` URIs intact so downstream checks fail closed.
  return decoded ?? raw;
}

const DIRECTORY_GRANT_SCALAR_KEYS: ReadonlySet<string> = new Set([
  'grantRoot',
  'root',
]);

const DIRECTORY_GRANT_ARRAY_KEYS: ReadonlySet<string> = new Set([
  'directories',
  'dirs',
]);

const CLAUDE_SEARCH_ROOT_SCALAR_KEYS: ReadonlySet<string> = new Set([
  'path',
]);

const ACP_SEARCH_ROOT_SCALAR_KEYS: ReadonlySet<string> = new Set([
  'path',
]);

const STANDARD_SEARCH_ROOT_SCALAR_KEYS: ReadonlySet<string> = new Set([
  'path',
  'directory',
  'dir',
]);

function canonicalSearchRootScalarKeys(request: HostedHarnessApprovalRequest): ReadonlySet<string> {
  if (request.harnessId === 'claude-code') return CLAUDE_SEARCH_ROOT_SCALAR_KEYS;
  if (normalizedAcpKind(request) !== undefined) return ACP_SEARCH_ROOT_SCALAR_KEYS;
  return STANDARD_SEARCH_ROOT_SCALAR_KEYS;
}

interface CollectedHarnessRequestPaths {
  readonly all: string[];
  readonly directoryGrants: Set<string>;
  readonly hasExplicitSearchRoot: boolean;
}

function collectHarnessRequestPathEntries(request: HostedHarnessApprovalRequest): CollectedHarnessRequestPaths {
  const collectedPaths: string[] = [];
  const seenPaths = new Set<string>();
  const directoryGrants = new Set<string>();
  let hasExplicitSearchRoot = false;
  const searchRootKeys = canonicalSearchRootScalarKeys(request);
  const isDirectoryGrantRequest = request.kind === 'permissions'
    || normalizedHarnessToolName(request.toolName, request.harnessId) === 'external_directory';
  const addPath = (
    value: unknown,
    opts?: { readonly directoryGrant?: boolean | undefined; readonly searchRoot?: boolean | undefined },
  ): void => {
    if (typeof value !== 'string') return;
    const trimmed = normalizeUriPath(value.trim());
    if (trimmed.length === 0) return;
    if (isDirectoryGrantRequest || opts?.directoryGrant) {
      directoryGrants.add(trimmed);
    }
    if (opts?.searchRoot) {
      hasExplicitSearchRoot = true;
    }
    if (seenPaths.has(trimmed)) return;
    seenPaths.add(trimmed);
    collectedPaths.push(trimmed);
  };
  const addPathList = (
    entries: unknown,
    opts?: { readonly directoryGrant?: boolean | undefined; readonly searchRoot?: boolean | undefined },
  ): void => {
    if (typeof entries === 'string') {
      addPath(entries, opts);
      return;
    }
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry === 'string') {
        addPath(entry, opts);
      } else if (entry !== null && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        for (const nestedKey of HARNESS_NESTED_PATH_KEYS) {
          addPath(rec[nestedKey], opts);
        }
      }
    }
  };
  const rawPatterns = Array.isArray(request.input['patterns'])
    ? (request.input['patterns'] as unknown[])
      .filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
    : [];
  const joinedPatterns = rawPatterns.length > 0 ? rawPatterns.join(', ') : undefined;
  const skipRegexPattern = effectiveApprovalKind(request) === 'tool' && CONTENT_REGEX_TOOL_NAMES.has(normalizedHarnessToolName(request.toolName, request.harnessId));

  for (const key of HARNESS_SCALAR_PATH_KEYS) {
    if (key === 'pattern') {
      if (skipRegexPattern) continue;
      if (
        joinedPatterns !== undefined
        && typeof request.input['pattern'] === 'string'
        && request.input['pattern'].trim() === joinedPatterns
      ) {
        continue;
      }
    }
    addPath(request.input[key], {
      directoryGrant: DIRECTORY_GRANT_SCALAR_KEYS.has(key),
      searchRoot: searchRootKeys.has(key),
    });
  }
  for (const arrayKey of ['patterns', 'paths', 'directories', 'dirs'] as const) {
    if (arrayKey === 'patterns' && skipRegexPattern) continue;
    addPathList(request.input[arrayKey], {
      directoryGrant: DIRECTORY_GRANT_ARRAY_KEYS.has(arrayKey),
    });
  }
  if (request.locations !== undefined) {
    addPathList(request.locations);
  }
  for (const listKey of ['locations', 'files', 'edits', 'file_ops'] as const) {
    addPathList(request.input[listKey]);
  }
  const notebookOps = request.input['notebook_operations'];
  if (notebookOps !== null && typeof notebookOps === 'object' && !Array.isArray(notebookOps)) {
    const nbRec = notebookOps as Record<string, unknown>;
    for (const nestedKey of HARNESS_NESTED_PATH_KEYS) {
      addPath(nbRec[nestedKey]);
    }
  }
  // Extract Codex `item/permissions/requestApproval` nested `permissions.fileSystem.{read,write}` paths.
  const permissionsObj = request.input['permissions'];
  const permissionsRec = permissionsObj !== null && typeof permissionsObj === 'object' && !Array.isArray(permissionsObj)
    ? (permissionsObj as Record<string, unknown>)
    : undefined;
  if (permissionsRec !== undefined) {
    addPath(permissionsRec['grantRoot'], { directoryGrant: true });
    addPathList(permissionsRec['paths'], { directoryGrant: true });
    addPathList(permissionsRec['patterns'], { directoryGrant: true });
  }
  for (const fsCandidate of [permissionsRec?.['fileSystem'], request.input['fileSystem']]) {
    if (fsCandidate === null || typeof fsCandidate !== 'object' || Array.isArray(fsCandidate)) continue;
    const fsRec = fsCandidate as Record<string, unknown>;
    addPathList(fsRec['read'], { directoryGrant: true });
    addPathList(fsRec['write'], { directoryGrant: true });
  }
  return { all: collectedPaths, directoryGrants, hasExplicitSearchRoot };
}

function collectHarnessRequestPaths(request: HostedHarnessApprovalRequest): string[] {
  return collectHarnessRequestPathEntries(request).all;
}

const HARNESS_COMMAND_FIELD_KEYS = [
  'command',
  'cmd',
  'argv',
  'script',
  'code',
  'expression',
  'source',
  'pattern',
] as const;

const HARNESS_SUBJECT_COMMAND_KEYS = [
  'cmd',
  'script',
  'code',
  'expression',
  'source',
  'pattern',
] as const;

const HARNESS_BASE_DIR_KEYS: readonly string[] = [
  'path',
  'directory',
  'dir',
  'root',
  'cwd',
  'working_dir',
  'basePath',
  'base_path',
  'search_path',
  'searchPath',
  'folder',
];

const SAFE_SHELL_BAREWORD_RE = /^[A-Za-z0-9_./:@%+=,-]+$/;
const SAFE_SHELL_TILDE_PATH_RE = /^~[A-Za-z0-9._-]*(?:\/[A-Za-z0-9_./:@%+=,-]*)?$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shellQuoteArg(arg: string): string {
  if (arg.length === 0) return "''";
  if (SAFE_SHELL_BAREWORD_RE.test(arg) || SAFE_SHELL_TILDE_PATH_RE.test(arg)) {
    return arg;
  }
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function shellQuoteArgv(argv: readonly string[]): string {
  return argv.map(shellQuoteArg).join(' ');
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * Format a harness command value (`string` or `string[]` argv) into a shell-safe
 * command string. Returns `undefined` when the value is absent, empty, or not a
 * verifiable `string` / `string[]`.
 */
export function formatHarnessCommandValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? value : undefined;
  }
  if (isStringArray(value)) {
    if (value.length === 0 || !value.some((entry) => entry.trim().length > 0)) {
      return undefined;
    }
    return shellQuoteArgv(value);
  }
  return undefined;
}

interface ExtractedHarnessCommandInfo {
  readonly extractedCommands: readonly string[];
  readonly preservedEntries: readonly Record<string, unknown>[];
  readonly preservedEntryCommands: readonly string[];
  readonly unverifiableReason?: string | undefined;
}

function appendCombinedBaseAndArgs(
  baseVal: unknown,
  rawArgs: readonly string[],
  emit: (text: string) => void,
): boolean {
  if (typeof baseVal === 'string' && baseVal.trim().length > 0) {
    emit(shellQuoteArgv([baseVal, ...rawArgs]));
    if (/\s/.test(baseVal.trim())) {
      emit(`${baseVal} ${shellQuoteArgv(rawArgs)}`);
    }
    return true;
  }
  if (isStringArray(baseVal) && baseVal.length > 0 && baseVal.some((entry) => entry.trim().length > 0)) {
    emit(shellQuoteArgv([...baseVal, ...rawArgs]));
    return true;
  }
  return false;
}

function resolveHarnessRelativeDir(rawDir: string, baseDir: string | undefined): string {
  if (baseDir === undefined) return rawDir;
  if (
    isAbsolute(rawDir)
    || rawDir.startsWith('~')
    || rawDir.startsWith('$')
    || /^[a-z][a-z0-9+.-]*:\/\//i.test(rawDir)
  ) {
    return rawDir;
  }
  if (isAbsolute(baseDir)) return resolve(baseDir, rawDir);
  if (baseDir === '~' || baseDir.startsWith('~/')) {
    if (rawDir === '.') return baseDir;
    const prefix = baseDir.endsWith('/') ? baseDir : `${baseDir}/`;
    return `${prefix}${rawDir}`;
  }
  return rawDir;
}

function extractHarnessCommandInfo(request: HostedHarnessApprovalRequest): ExtractedHarnessCommandInfo {
  const extractedCommands: string[] = [];
  const seenCommands = new Set<string>();
  const preservedEntries: Record<string, unknown>[] = [];
  const preservedEntryCommands: string[] = [];
  const seenPreservedEntryCommands = new Set<string>();
  let unverifiableReason: string | undefined;

  const addCommand = (text: string): void => {
    if (text.trim().length === 0 || seenCommands.has(text)) return;
    seenCommands.add(text);
    extractedCommands.push(text);
  };

  const addPreservedEntryCommand = (text: string): void => {
    if (text.trim().length === 0 || seenPreservedEntryCommands.has(text)) return;
    seenPreservedEntryCommands.add(text);
    preservedEntryCommands.push(text);
  };

  for (const dirKey of ['working_dir', 'cwd'] as const) {
    if (!Object.prototype.hasOwnProperty.call(request.input, dirKey)) continue;
    const rawDir = request.input[dirKey];
    if (rawDir !== undefined && rawDir !== null && typeof rawDir !== 'string') {
      unverifiableReason ??= `command field "${dirKey}" is not a verifiable string`;
    }
  }

  for (const key of HARNESS_COMMAND_FIELD_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(request.input, key)) continue;
    const raw = request.input[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw === 'string') {
      if (raw.trim().length > 0) addCommand(raw);
      continue;
    }
    if (Array.isArray(raw)) {
      if (!isStringArray(raw)) {
        unverifiableReason ??= `command field "${key}" contains a non-string argv element`;
        continue;
      }
      const formatted = formatHarnessCommandValue(raw);
      if (formatted !== undefined) addCommand(formatted);
      continue;
    }
    unverifiableReason ??= `command field "${key}" is not a verifiable string or string[]`;
  }

  // Combine `{ command|cmd|argv: string | string[], args: string[] }` argv pairs
  // so `reachesProductPastGate` inspects the full command line alongside `neverRunMatchIn`.
  // Fail closed on non-array `args`, non-string elements, or non-empty `args` with no verifiable base.
  if (Object.prototype.hasOwnProperty.call(request.input, 'args')) {
    const rawArgs = request.input['args'];
    if (rawArgs !== undefined && rawArgs !== null) {
      if (!Array.isArray(rawArgs)) {
        unverifiableReason ??= 'command field "args" is not a verifiable string[]';
      } else if (!isStringArray(rawArgs)) {
        unverifiableReason ??= 'command field "args" contains a non-string argv element';
      } else if (rawArgs.length > 0) {
        let combinedAny = false;
        for (const baseKey of ['command', 'cmd', 'argv'] as const) {
          if (appendCombinedBaseAndArgs(request.input[baseKey], rawArgs, addCommand)) {
            combinedAny = true;
          }
        }
        if (!combinedAny) {
          unverifiableReason ??= 'command field "args" has no verifiable base command';
        }
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(request.input, 'commands')) {
    const rawCommands = request.input['commands'];
    if (rawCommands !== undefined && rawCommands !== null) {
      if (!Array.isArray(rawCommands)) {
        unverifiableReason ??= 'command field "commands" is not a verifiable array';
      } else {
        for (const entry of rawCommands) {
          if (typeof entry === 'string') {
            if (entry.trim().length > 0) addCommand(entry);
            continue;
          }
          if (Array.isArray(entry)) {
            if (!isStringArray(entry)) {
              unverifiableReason ??= 'command field "commands" contains a non-string argv entry';
              continue;
            }
            const formatted = formatHarnessCommandValue(entry);
            if (formatted !== undefined) addCommand(formatted);
            continue;
          }
          if (!isPlainRecord(entry)) {
            unverifiableReason ??= 'command field "commands" contains an unverifiable entry';
            continue;
          }
          let entryValid = true;
          for (const dirKey of ['working_dir', 'cwd'] as const) {
            if (!Object.prototype.hasOwnProperty.call(entry, dirKey)) continue;
            const rawDir = entry[dirKey];
            if (rawDir !== undefined && rawDir !== null && typeof rawDir !== 'string') {
              unverifiableReason ??= `command field "commands[].${dirKey}" is not a verifiable string`;
              entryValid = false;
              break;
            }
          }
          if (!entryValid) continue;

          const hasCmd = Object.prototype.hasOwnProperty.call(entry, 'cmd') && entry['cmd'] !== undefined && entry['cmd'] !== null;
          const hasCmdBase64 = Object.prototype.hasOwnProperty.call(entry, 'cmd_base64') && entry['cmd_base64'] !== undefined && entry['cmd_base64'] !== null;
          const hasCommand = Object.prototype.hasOwnProperty.call(entry, 'command') && entry['command'] !== undefined && entry['command'] !== null;
          const hasArgv = Object.prototype.hasOwnProperty.call(entry, 'argv') && entry['argv'] !== undefined && entry['argv'] !== null;
          if (!hasCmd && !hasCmdBase64 && !hasCommand && !hasArgv) {
            unverifiableReason ??= 'command field "commands" contains an entry without a verifiable command';
            continue;
          }
          if (hasCmdBase64 && typeof entry['cmd_base64'] !== 'string') {
            unverifiableReason ??= 'command field "commands[].cmd_base64" is not a verifiable string';
            continue;
          }

          let entryArgs: readonly string[] | undefined;
          if (Object.prototype.hasOwnProperty.call(entry, 'args')) {
            const rawEntryArgs = entry['args'];
            if (rawEntryArgs !== undefined && rawEntryArgs !== null) {
              if (!Array.isArray(rawEntryArgs)) {
                unverifiableReason ??= 'command field "commands[].args" is not a verifiable string[]';
                continue;
              }
              if (!isStringArray(rawEntryArgs)) {
                unverifiableReason ??= 'command field "commands[].args" contains a non-string argv element';
                continue;
              }
              entryArgs = rawEntryArgs;
            }
          }

          const entryMeta: Record<string, unknown> = {};
          for (const metaKey of ['cwd', 'working_dir', 'env'] as const) {
            if (Object.prototype.hasOwnProperty.call(entry, metaKey) && entry[metaKey] !== undefined) {
              entryMeta[metaKey] = entry[metaKey];
            }
          }

          let primaryCmd: string | undefined;
          const entryCommands: string[] = [];
          const seenEntryCommands = new Set<string>();
          const pushEntryCmd = (text: string): void => {
            if (text.trim().length === 0 || seenEntryCommands.has(text)) return;
            seenEntryCommands.add(text);
            entryCommands.push(text);
          };

          for (const field of ['cmd', 'command', 'argv'] as const) {
            if (!Object.prototype.hasOwnProperty.call(entry, field)) continue;
            const fieldVal = entry[field];
            if (fieldVal === undefined || fieldVal === null) continue;
            if (typeof fieldVal === 'string') {
              if (fieldVal.trim().length > 0) {
                if (field === 'cmd') primaryCmd = fieldVal;
                pushEntryCmd(fieldVal);
              }
              continue;
            }
            if (Array.isArray(fieldVal) && isStringArray(fieldVal)) {
              const formatted = formatHarnessCommandValue(fieldVal);
              if (formatted !== undefined) {
                if (field === 'cmd') primaryCmd = formatted;
                pushEntryCmd(formatted);
              }
              continue;
            }
            unverifiableReason ??= `command field "commands[].${field}" is not a verifiable string or string[]`;
            entryValid = false;
            break;
          }
          if (!entryValid) continue;

          if (entryArgs !== undefined && entryArgs.length > 0) {
            let combinedEntryBase = false;
            for (const baseKey of ['cmd', 'command', 'argv'] as const) {
              if (appendCombinedBaseAndArgs(entry[baseKey], entryArgs, pushEntryCmd)) {
                combinedEntryBase = true;
              }
            }
            if (!combinedEntryBase) {
              unverifiableReason ??= 'command field "commands[].args" has no verifiable base command';
              continue;
            }
          }

          let emittedPrimaryWithBase64 = false;
          if (hasCmdBase64 && typeof entry['cmd_base64'] === 'string') {
            preservedEntries.push({
              ...entryMeta,
              cmd_base64: entry['cmd_base64'],
              ...(primaryCmd !== undefined ? { cmd: primaryCmd } : {}),
            });
            emittedPrimaryWithBase64 = primaryCmd !== undefined;
          }
          for (const cmdText of entryCommands) {
            addPreservedEntryCommand(cmdText);
            if (emittedPrimaryWithBase64 && cmdText === primaryCmd) continue;
            preservedEntries.push({ ...entryMeta, cmd: cmdText });
          }
        }
      }
    }
  }

  return {
    extractedCommands,
    preservedEntries,
    preservedEntryCommands,
    ...(unverifiableReason !== undefined ? { unverifiableReason } : {}),
  };
}

function applyNormalizedHarnessWorkingDirs(
  args: Record<string, unknown>,
  requestCwd: string | undefined,
  fallbackToRequestCwd = true,
): void {
  const reqCwd = typeof requestCwd === 'string' && requestCwd.trim().length > 0
    ? requestCwd.trim()
    : undefined;
  const resolvedInputWorkingDir = typeof args['working_dir'] === 'string' && args['working_dir'].trim().length > 0
    ? resolveHarnessRelativeDir(args['working_dir'].trim(), reqCwd)
    : undefined;
  const resolvedInputCwd = typeof args['cwd'] === 'string' && args['cwd'].trim().length > 0
    ? resolveHarnessRelativeDir(args['cwd'].trim(), reqCwd)
    : undefined;
  if (resolvedInputWorkingDir !== undefined) {
    args['working_dir'] = resolvedInputWorkingDir;
  }
  if (resolvedInputCwd !== undefined) {
    args['cwd'] = resolvedInputCwd;
  }
  if (resolvedInputWorkingDir === undefined) {
    const fallbackDir = resolvedInputCwd ?? (fallbackToRequestCwd ? reqCwd : undefined);
    if (fallbackDir !== undefined) {
      args['working_dir'] = fallbackDir;
    }
  }
}

/**
 * Normalize approval input arguments so shell command fields (`command`, `cmd`,
 * `argv`, `script`, `code`, `expression`, `source`, `pattern`, `summary`) and
 * file/tool path fields (`file_path`, `filePath`, `notebook_path`, `grantRoot`,
 * `patterns`, `locations`, `directory`, `dir`, dual move/copy paths, etc.) are
 * always populated before policy checks (`neverRunMatchIn`,
 * `reachesProductPastGate`, `permissionManager.checkDetailed`).
 */
export function normalizeHarnessApprovalRequestArgs(
  request: HostedHarnessApprovalRequest,
): Record<string, unknown> {
  const args: Record<string, unknown> = {
    ...request.input,
    harnessId: request.harnessId,
    summary: request.summary,
  };
  if (effectiveApprovalKind(request) === 'command') {
    const info = extractHarnessCommandInfo(request);
    const hasRawStringCommand = typeof request.input['command'] === 'string'
      && request.input['command'].trim().length > 0;
    const rawCommandValue = request.input['command'];
    const rawCommandUnverifiable = rawCommandValue !== undefined
      && rawCommandValue !== null
      && typeof rawCommandValue !== 'string'
      && !isStringArray(rawCommandValue);

    if (!hasRawStringCommand && !rawCommandUnverifiable) {
      const firstCommand = info.extractedCommands[0] ?? info.preservedEntryCommands[0];
      if (firstCommand !== undefined) {
        args['command'] = firstCommand;
      } else if (
        info.unverifiableReason === undefined
        && info.preservedEntries.length === 0
        && typeof request.summary === 'string'
        && request.summary.trim().length > 0
      ) {
        args['command'] = request.summary;
      }
    }

    if (info.preservedEntries.length > 0 || info.extractedCommands.length > 0) {
      const normalizedCommands: Array<Record<string, unknown>> = [...info.preservedEntries];
      const existingPlainCmds = new Set<string>();
      for (const entry of normalizedCommands) {
        if (
          typeof entry['cmd'] === 'string'
          && entry['cmd_base64'] === undefined
          && entry['cwd'] === undefined
          && entry['working_dir'] === undefined
          && entry['env'] === undefined
        ) {
          existingPlainCmds.add(entry['cmd']);
        }
      }
      for (const cmd of info.extractedCommands) {
        if (!existingPlainCmds.has(cmd)) {
          existingPlainCmds.add(cmd);
          normalizedCommands.push({ cmd });
        }
      }
      if (normalizedCommands.length > 0) {
        args['commands'] = normalizedCommands;
      }
    }

    applyNormalizedHarnessWorkingDirs(args, request.cwd);
    return args;
  }

  const reqCwd = typeof request.cwd === 'string' && request.cwd.trim().length > 0
    ? request.cwd.trim()
    : undefined;
  const hasExplicitInputDir = (typeof args['working_dir'] === 'string' && args['working_dir'].trim().length > 0)
    || (typeof args['cwd'] === 'string' && args['cwd'].trim().length > 0);
  const resolveExplicitPath = (raw: string): string => (
    !hasExplicitInputDir && reqCwd !== undefined
      ? resolveHarnessRelativeDir(raw, reqCwd)
      : raw
  );
  if (!hasExplicitInputDir && reqCwd !== undefined) {
    for (const key of ['path', 'file', 'target'] as const) {
      if (typeof args[key] === 'string' && (args[key] as string).trim().length > 0) {
        args[key] = resolveHarnessRelativeDir((args[key] as string).trim(), reqCwd);
      }
    }
    for (const listKey of ['files', 'edits'] as const) {
      if (Array.isArray(args[listKey])) {
        args[listKey] = (args[listKey] as unknown[]).map((entry) => {
          if (entry !== null && typeof entry === 'object' && typeof (entry as Record<string, unknown>)['path'] === 'string') {
            const p = ((entry as Record<string, unknown>)['path'] as string).trim();
            if (p.length > 0) {
              return { ...(entry as Record<string, unknown>), path: resolveHarnessRelativeDir(p, reqCwd) };
            }
          }
          return entry;
        });
      }
    }
    if (Array.isArray(args['file_ops'])) {
      args['file_ops'] = (args['file_ops'] as unknown[]).map((entry) => {
        if (entry !== null && typeof entry === 'object') {
          const rec = entry as Record<string, unknown>;
          const next = { ...rec };
          if (typeof rec['source'] === 'string' && rec['source'].trim().length > 0) {
            next['source'] = resolveHarnessRelativeDir(rec['source'].trim(), reqCwd);
          }
          if (typeof rec['destination'] === 'string' && rec['destination'].trim().length > 0) {
            next['destination'] = resolveHarnessRelativeDir(rec['destination'].trim(), reqCwd);
          }
          return next;
        }
        return entry;
      });
    }
    const nb = args['notebook_operations'];
    if (nb !== null && typeof nb === 'object' && !Array.isArray(nb)) {
      const nbRec = nb as Record<string, unknown>;
      if (typeof nbRec['path'] === 'string' && nbRec['path'].trim().length > 0) {
        args['notebook_operations'] = { ...nbRec, path: resolveHarnessRelativeDir(nbRec['path'].trim(), reqCwd) };
      }
    }
  }
  const collectedPaths = collectHarnessRequestPaths(request).map(resolveExplicitPath);
  if (collectedPaths.length > 0) {
    const existingPath = typeof args['path'] === 'string' && args['path'].trim().length > 0
      ? args['path']
      : undefined;
    if (existingPath === undefined) {
      args['path'] = collectedPaths[0];
    }
    const hasExistingList = Array.isArray(args['files'])
      || Array.isArray(args['edits'])
      || Array.isArray(args['file_ops'])
      || Boolean(args['notebook_operations']);
    if (collectedPaths.length > 1 || hasExistingList) {
      const existingFiles = Array.isArray(args['files']) ? [...args['files']] : [];
      const presentInLists = new Set<string>();
      for (const list of [existingFiles, Array.isArray(args['edits']) ? args['edits'] : []]) {
        for (const entry of list) {
          if (entry !== null && typeof entry === 'object' && typeof (entry as Record<string, unknown>)['path'] === 'string') {
            const trimmed = ((entry as Record<string, unknown>)['path'] as string).trim();
            if (trimmed.length > 0) presentInLists.add(trimmed);
          }
        }
      }
      const missingEntries = collectedPaths
        .filter((path) => !presentInLists.has(path))
        .map((path) => ({ path }));
      if (missingEntries.length > 0) {
        args['files'] = [...existingFiles, ...missingEntries];
      }
    }
  }
  applyNormalizedHarnessWorkingDirs(args, request.cwd, collectedPaths.length === 0);
  return args;
}

function findModelNeverMatch(request: HostedHarnessApprovalRequest): string | undefined {
  const strippedTool = request.toolName.includes(':')
    ? request.toolName.slice(request.toolName.indexOf(':') + 1)
    : request.toolName;
  const candidates = [
    request.toolName,
    strippedTool,
    request.input['capabilityId'],
    request.input['capability'],
    request.input['id'],
    request.input['method'],
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (trimmed && MODEL_NEVER_CAPABILITY_IDS.has(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

export interface HostedHarnessPolicyDenyOptions {
  readonly userRuleStore?: Pick<UserPermissionRuleAccess, 'rules'> | null | undefined;
  readonly neverRunPatterns?: readonly string[] | (() => readonly string[]) | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly sandboxEnabled?: (() => unknown) | undefined;
  readonly extraCheck?: ((request: HostedHarnessApprovalRequest) => string | undefined) | undefined;
}

function collectNeverRunPatterns(
  options: Pick<HostedHarnessPolicyDenyOptions, 'userRuleStore' | 'neverRunPatterns'>,
  directories: readonly (string | undefined)[],
): readonly NeverRunPattern[] {
  const raw: string[] = [];
  const seenDirs = new Set<string | undefined>();
  if (options.userRuleStore) {
    for (const directory of directories) {
      if (seenDirs.has(directory)) continue;
      seenDirs.add(directory);
      for (const rule of options.userRuleStore.rules(directory)) {
        if (rule.type === 'never-run' && rule.effect === 'deny') {
          for (const cmd of rule.commands) raw.push(cmd);
        }
      }
    }
  }
  if (options.neverRunPatterns) {
    const configured = typeof options.neverRunPatterns === 'function'
      ? options.neverRunPatterns()
      : options.neverRunPatterns;
    for (const cmd of configured) raw.push(cmd);
  }
  if (raw.length === 0) return [];
  const seen = new Set<string>();
  const patterns: NeverRunPattern[] = [];
  for (const text of raw) {
    if (seen.has(text)) continue;
    seen.add(text);
    const parsed = parseNeverRunPattern(text);
    if (parsed) patterns.push(parsed);
  }
  return patterns;
}

export interface CanonicalHarnessGateTarget {
  readonly toolName: string;
  readonly definition: ToolDefinition;
}

/**
 * Canonicalize a hosted CLI harness approval request into the GoodVibes gate's
 * native tool name and side-effect definition so policy checks (`callShellTexts`,
 * `reachesProductPastGate`, `PermissionManager.checkDetailed`) evaluate
 * `command`, `file-change`, and `permissions` requests consistently regardless
 * of harness-specific tool names (`Bash`, `Write`, `apply_patch`, etc.).
 */
export function canonicalizeHarnessGateTarget(
  request: HostedHarnessApprovalRequest,
): CanonicalHarnessGateTarget {
  const kind = effectiveApprovalKind(request);
  const acpKind = normalizedAcpKind(request);
  const readOnlyFs = isLikelyReadOnlyFsRequest(request);
  const toolName = kind === 'command'
    ? 'exec'
    : kind === 'file-change'
      ? 'edit'
      : readOnlyFs
        ? 'read'
        : acpKind !== undefined
          ? `acp:${acpKind}`
          : request.toolName;
  const sideEffects: ToolSideEffect[] = kind === 'command'
    ? ['exec']
    : kind === 'permissions'
      ? ['exec', 'write_fs']
      : kind === 'file-change'
        ? ['write_fs']
        : readOnlyFs
          ? ['read_fs']
          : [];
  const category: PermissionCategory | undefined = kind === 'command' || kind === 'permissions'
    ? 'execute'
    : kind === 'file-change'
      ? 'write'
      : readOnlyFs
        ? 'read'
        : undefined;
  let commandSubjectKeys: string[] | undefined;
  if (kind === 'command') {
    commandSubjectKeys = [];
    const rawCommand = request.input['command'];
    const commandNormalizedAsString = rawCommand === undefined
      || rawCommand === null
      || typeof rawCommand === 'string'
      || isStringArray(rawCommand);
    if (commandNormalizedAsString) {
      commandSubjectKeys.push('command');
    }
    for (const key of HARNESS_SUBJECT_COMMAND_KEYS) {
      if (typeof request.input[key] === 'string') {
        commandSubjectKeys.push(key);
      }
    }
  }
  return {
    toolName,
    definition: {
      name: toolName,
      description: request.summary || `Hosted ${request.harnessId} ${request.toolName}`,
      parameters: {},
      sideEffects,
      ...(category !== undefined ? { category } : {}),
      ...(kind === 'command' && commandSubjectKeys !== undefined && commandSubjectKeys.length > 0
        ? { subjects: { commands: commandSubjectKeys } }
        : readOnlyFs
          ? { subjects: { paths: ['path', 'files[].path'] } }
          : {}),
    },
  };
}

const GOODVIBES_HOME_VAR_RE = /\$\{?GOODVIBES_(?:DAEMON_)?HOME\}?/;
const HOME_VAR_RE = /\$\{HOME\}|\$HOME\b/;
const HOME_VAR_GLOBAL_RE = /\$\{HOME\}|\$HOME\b/g;
const HARNESS_GLOB_META_RE = /[*?[{]/;
const HARNESS_DOT_DOT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const MAX_HARNESS_BRACE_DEPTH = 3;
const MAX_HARNESS_BRACE_VARIANTS = 32;

function pathWithinDir(candidate: string, directory: string): boolean {
  const rel = relative(directory, candidate);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function substituteHarnessHomeVars(text: string, probe: ProductReachProbe): string | null {
  if (GOODVIBES_HOME_VAR_RE.test(text)) return null;
  if (HOME_VAR_RE.test(text)) {
    const home = probe.home;
    if (!home) return null;
    return text.replace(HOME_VAR_GLOBAL_RE, () => home);
  }
  return text;
}

/**
 * Bounded `{a,b}` brace expansion performed BEFORE `path.resolve` so `..`
 * segments cannot cancel brace tokens and every alternative (including
 * absolute, `~`, `file://`, and `..` branches) is checked independently.
 * Returns `null` (fail closed) on unbalanced braces, nesting deeper than
 * `MAX_HARNESS_BRACE_DEPTH`, or cardinality above `MAX_HARNESS_BRACE_VARIANTS`.
 */
function expandHarnessBraces(raw: string): string[] | null {
  if (!raw.includes('{') && !raw.includes('}')) return [raw];
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '{') {
      depth++;
      if (depth > MAX_HARNESS_BRACE_DEPTH) return null;
    } else if (ch === '}') {
      depth--;
      if (depth < 0) return null;
    }
  }
  if (depth !== 0) return null;

  const results: string[] = [];
  const queue: string[] = [raw];
  while (queue.length > 0) {
    const current = queue.shift()!;
    let expanded = false;
    let cursor = 0;
    while (cursor < current.length) {
      const openIdx = current.indexOf('{', cursor);
      if (openIdx < 0) break;
      let innerDepth = 0;
      let closeIdx = -1;
      const alternatives: string[] = [];
      let partStart = openIdx + 1;
      for (let i = openIdx + 1; i < current.length; i++) {
        const ch = current[i];
        if (ch === '{') {
          innerDepth++;
        } else if (ch === '}') {
          if (innerDepth === 0) {
            closeIdx = i;
            alternatives.push(current.slice(partStart, i));
            break;
          }
          innerDepth--;
        } else if (ch === ',' && innerDepth === 0) {
          alternatives.push(current.slice(partStart, i));
          partStart = i + 1;
        }
      }
      if (closeIdx < 0) return null;
      if (alternatives.length <= 1) {
        cursor = closeIdx + 1;
        continue;
      }
      const prefix = current.slice(0, openIdx);
      const suffix = current.slice(closeIdx + 1);
      if (results.length + queue.length + alternatives.length > MAX_HARNESS_BRACE_VARIANTS) {
        return null;
      }
      for (const alt of alternatives) {
        queue.push(`${prefix}${alt}${suffix}`);
      }
      expanded = true;
      break;
    }
    if (!expanded) {
      results.push(current);
      if (results.length > MAX_HARNESS_BRACE_VARIANTS) return null;
    }
  }
  return results;
}

function expandLeadingTildeWithoutResolve(text: string, probe: ProductReachProbe): string | null {
  if (text === '~') {
    return probe.home ? resolve(probe.home) : null;
  }
  if (text.startsWith('~/')) {
    if (!probe.home) return null;
    const homeAbs = resolve(probe.home);
    const homePrefix = homeAbs.endsWith(sep) ? homeAbs : `${homeAbs}${sep}`;
    return `${homePrefix}${text.slice(2)}`;
  }
  if (text.startsWith('~')) {
    // `~otheruser`: fail closed rather than guessing another account's home.
    return null;
  }
  return text;
}

function expandHarnessPath(
  raw: string,
  baseDir: string | undefined,
  probe: ProductReachProbe,
): string | null {
  const decoded = decodeFileUriStrict(raw.trim());
  if (decoded === null) return null;
  if (decoded.length === 0) return '';
  const substituted = substituteHarnessHomeVars(decoded, probe);
  if (substituted === null) return null;
  const expanded = expandLeadingTildeWithoutResolve(substituted, probe);
  if (expanded === null) return null;
  // Never let `path.resolve` collapse `..` segments against glob/brace metacharacters.
  if (HARNESS_GLOB_META_RE.test(expanded) || expanded.includes('}')) {
    return null;
  }
  return resolve(baseDir ?? '/', expanded);
}

function harnessVariantReachesHomes(
  variant: string,
  baseDir: string | undefined,
  homes: readonly string[],
  probe: ProductReachProbe,
  enclosingAncestorCounts: boolean,
): boolean {
  const decoded = decodeFileUriStrict(variant.trim());
  if (decoded === null) return true;
  if (decoded.length === 0) return false;
  const substituted = substituteHarnessHomeVars(decoded, probe);
  if (substituted === null) return true;
  const text = expandLeadingTildeWithoutResolve(substituted, probe);
  if (text === null) return true;

  // Detect glob/brace metacharacters BEFORE calling `path.resolve`, so `..`
  // segments cannot cancel `**`, `*`, `?`, `[...]`, or `{...}` tokens.
  const glob = HARNESS_GLOB_META_RE.exec(text);
  if (glob) {
    const rawPrefix = text.slice(0, glob.index);
    const rawSuffix = text.slice(glob.index);
    if (
      HARNESS_DOT_DOT_SEGMENT_RE.test(rawSuffix)
      || rawSuffix.includes('~')
      || rawSuffix.includes('$')
    ) {
      return true;
    }
    let baseDirResolved: string;
    if (rawPrefix.length === 0) {
      baseDirResolved = resolve(baseDir ?? '/');
    } else if (rawPrefix.endsWith('/') || rawPrefix.endsWith(sep)) {
      baseDirResolved = resolve(baseDir ?? '/', rawPrefix);
    } else {
      baseDirResolved = dirname(resolve(baseDir ?? '/', `${rawPrefix}x`));
    }
    const realBase = probe.realPath ? probe.realPath(baseDirResolved) : baseDirResolved;
    return homes.some((home) =>
      pathWithinDir(home, baseDirResolved)
      || pathWithinDir(baseDirResolved, home)
      || pathWithinDir(home, realBase)
      || pathWithinDir(realBase, home),
    );
  }

  const given = resolve(baseDir ?? '/', text);
  const real = probe.realPath ? probe.realPath(given) : given;
  return homes.some((home) => {
    if (pathWithinDir(given, home) || pathWithinDir(real, home)) return true;
    if (enclosingAncestorCounts && (pathWithinDir(home, given) || pathWithinDir(home, real))) return true;
    return false;
  });
}

function harnessPathReachesHomes(
  raw: string,
  baseDir: string | undefined,
  homes: readonly string[],
  probe: ProductReachProbe,
  enclosingAncestorCounts: boolean,
): boolean {
  const decoded = decodeFileUriStrict(raw.trim());
  if (decoded === null) return true;
  if (decoded.length === 0) return false;
  const substituted = substituteHarnessHomeVars(decoded, probe);
  if (substituted === null) return true;
  const variants = expandHarnessBraces(substituted);
  if (variants === null) return true;
  return variants.some((variant) =>
    harnessVariantReachesHomes(variant, baseDir, homes, probe, enclosingAncestorCounts),
  );
}

function requestPathsReachProductHome(
  request: HostedHarnessApprovalRequest,
  normalizedArgs: Record<string, unknown>,
  directory: string | undefined,
  homes: readonly string[],
  probe: ProductReachProbe,
): boolean {
  if (effectiveApprovalKind(request) === 'command' || homes.length === 0) return false;
  const resolvedHomes = [...new Set(homes.flatMap((home) => {
    const abs = resolve(home);
    const real = probe.realPath ? probe.realPath(abs) : abs;
    return real !== abs ? [abs, real] : [abs];
  }))];
  const expandedDir = directory !== undefined ? expandHarnessPath(directory, undefined, probe) : undefined;
  if (expandedDir === null) return true;
  const baseDir = expandedDir || undefined;

  // If the request explicitly sets `request.cwd` inside a product home, refuse even without explicit paths.
  if (typeof request.cwd === 'string' && request.cwd.trim().length > 0) {
    if (harnessPathReachesHomes(request.cwd, undefined, resolvedHomes, probe, false)) {
      return true;
    }
  }

  const recursiveSearch = isRecursiveSearchTool(request);
  const isPermissionsGrant = effectiveApprovalKind(request) === 'permissions'
    || normalizedHarnessToolName(request.toolName, request.harnessId) === 'external_directory';
  const collected = collectHarnessRequestPathEntries(request);
  const synthesizedWorkingDir = typeof request.cwd === 'string' && request.cwd.trim().length > 0
    && !(typeof request.input['working_dir'] === 'string' && request.input['working_dir'].trim().length > 0)
    && !(typeof request.input['cwd'] === 'string' && request.input['cwd'].trim().length > 0)
    ? normalizeUriPath(request.cwd.trim())
    : undefined;
  const candidates = new Set<string>(collected.all);
  for (const extracted of extractPathArgs(normalizedArgs)) {
    // Do not promote a working_dir synthesized solely from `request.cwd` into an enclosing-ancestor
    // search/grant candidate when an explicit root was supplied (`request.cwd` is checked above and
    // re-added below when recursiveSearch has no explicit search root).
    if (
      synthesizedWorkingDir !== undefined
      && extracted === synthesizedWorkingDir
      && !candidates.has(extracted)
    ) {
      continue;
    }
    candidates.add(extracted);
  }

  // Also resolve glob/relative patterns against EVERY explicit base-directory operand when provided
  // (e.g. `Glob({ path: '/tmp/ws', basePath: '/home/user', pattern: '.goodvibes/*' })`).
  const explicitBases: string[] = [];
  const seenRawBases = new Set<string>();
  for (const baseKey of HARNESS_BASE_DIR_KEYS) {
    const rawBase = request.input[baseKey];
    if (typeof rawBase !== 'string') continue;
    const trimmedBase = rawBase.trim();
    if (trimmedBase.length === 0 || seenRawBases.has(trimmedBase)) continue;
    seenRawBases.add(trimmedBase);
    const decodedBase = decodeFileUriStrict(trimmedBase);
    if (decodedBase === null) return true;
    const substitutedBase = substituteHarnessHomeVars(decodedBase, probe);
    if (substitutedBase === null) return true;
    const baseVariants = expandHarnessBraces(substitutedBase);
    if (baseVariants === null) return true;
    for (const baseVariant of baseVariants) {
      if (HARNESS_GLOB_META_RE.test(baseVariant)) {
        if (harnessVariantReachesHomes(baseVariant, baseDir, resolvedHomes, probe, true)) {
          return true;
        }
        continue;
      }
      const resolvedBase = expandHarnessPath(baseVariant, baseDir, probe);
      if (resolvedBase === null) return true;
      if (resolvedBase !== '' && resolvedBase !== baseDir && !explicitBases.includes(resolvedBase)) {
        explicitBases.push(resolvedBase);
      }
    }
  }

  // For recursive search tools (Grep, Glob, ripgrep, etc.), filename filters such as `glob` or `pattern`
  // do not constrain the search root — always check `cwd`/`directory` whenever no explicit search root was supplied.
  if (recursiveSearch && !collected.hasExplicitSearchRoot) {
    const fallbackDir = request.cwd || directory;
    if (fallbackDir !== undefined && fallbackDir.trim().length > 0) {
      candidates.add(fallbackDir);
    }
  }

  for (const raw of candidates) {
    const enclosingAncestorCounts = recursiveSearch || isPermissionsGrant || collected.directoryGrants.has(raw);
    if (harnessPathReachesHomes(raw, baseDir, resolvedHomes, probe, enclosingAncestorCounts)) {
      return true;
    }
    for (const explicitBase of explicitBases) {
      if (harnessPathReachesHomes(raw, explicitBase, resolvedHomes, probe, enclosingAncestorCounts)) {
        return true;
      }
    }
  }
  return false;
}

function commandDirectoriesReachProductHome(
  request: HostedHarnessApprovalRequest,
  directory: string | undefined,
  homes: readonly string[],
  probe: ProductReachProbe,
): boolean {
  if (homes.length === 0) return false;
  const resolvedHomes = [...new Set(homes.flatMap((home) => {
    const abs = resolve(home);
    const real = probe.realPath ? probe.realPath(abs) : abs;
    return real !== abs ? [abs, real] : [abs];
  }))];
  const expandedDir = directory !== undefined ? expandHarnessPath(directory, undefined, probe) : undefined;
  if (expandedDir === null) return true;
  const baseDir = expandedDir || undefined;

  let effectiveBaseDir = baseDir;
  if (typeof request.cwd === 'string' && request.cwd.trim().length > 0) {
    if (harnessPathReachesHomes(request.cwd, baseDir, resolvedHomes, probe, false)) {
      return true;
    }
    const expandedReqCwd = expandHarnessPath(request.cwd, baseDir, probe);
    if (expandedReqCwd === null) return true;
    if (expandedReqCwd !== '') effectiveBaseDir = expandedReqCwd;
  }

  const topAnchors: Array<string | undefined> = [effectiveBaseDir];
  const addAnchor = (anchor: string | undefined): void => {
    if (anchor !== undefined && !topAnchors.includes(anchor)) topAnchors.push(anchor);
  };

  let resolvedWorkingDirAnchor: string | undefined;
  for (const dirKey of ['working_dir', 'cwd'] as const) {
    const raw = request.input[dirKey];
    if (typeof raw !== 'string' || raw.trim().length === 0) continue;
    if (harnessPathReachesHomes(raw, effectiveBaseDir, resolvedHomes, probe, false)) {
      return true;
    }
    const resolved = expandHarnessPath(raw, effectiveBaseDir, probe);
    if (resolved === null) return true;
    if (resolved !== '') {
      addAnchor(resolved);
      if (dirKey === 'working_dir') resolvedWorkingDirAnchor = resolved;
    }
  }
  const rawInputCwd = request.input['cwd'];
  if (
    resolvedWorkingDirAnchor !== undefined
    && typeof rawInputCwd === 'string'
    && rawInputCwd.trim().length > 0
  ) {
    if (harnessPathReachesHomes(rawInputCwd, resolvedWorkingDirAnchor, resolvedHomes, probe, false)) {
      return true;
    }
    const nestedCwd = expandHarnessPath(rawInputCwd, resolvedWorkingDirAnchor, probe);
    if (nestedCwd === null) return true;
    if (nestedCwd !== '') addAnchor(nestedCwd);
  }

  const rawCommands = request.input['commands'];
  if (Array.isArray(rawCommands)) {
    for (const entry of rawCommands) {
      if (!isPlainRecord(entry)) continue;
      const entryWd = typeof entry['working_dir'] === 'string' && entry['working_dir'].trim().length > 0
        ? entry['working_dir'].trim()
        : undefined;
      const entryCwd = typeof entry['cwd'] === 'string' && entry['cwd'].trim().length > 0
        ? entry['cwd'].trim()
        : undefined;
      if (entryWd === undefined && entryCwd === undefined) continue;
      for (const anchor of topAnchors) {
        if (entryWd !== undefined) {
          if (harnessPathReachesHomes(entryWd, anchor, resolvedHomes, probe, false)) {
            return true;
          }
          if (entryCwd !== undefined) {
            const resolvedEntryWd = expandHarnessPath(entryWd, anchor, probe);
            if (resolvedEntryWd === null) return true;
            if (harnessPathReachesHomes(entryCwd, resolvedEntryWd || anchor, resolvedHomes, probe, false)) {
              return true;
            }
          }
        }
        if (entryCwd !== undefined) {
          if (harnessPathReachesHomes(entryCwd, anchor, resolvedHomes, probe, false)) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

function requestReachesProductPastGate(
  request: HostedHarnessApprovalRequest,
  normalizedArgs: Record<string, unknown>,
  directory: string | undefined,
  sandboxSetting?: unknown,
): boolean {
  const isCommand = effectiveApprovalKind(request) === 'command';
  if (isCommand) {
    if (extractHarnessCommandInfo(request).unverifiableReason !== undefined) {
      return true;
    }
  }
  const { toolName, definition } = canonicalizeHarnessGateTarget(request);
  const homes = productHomeDirectories();
  const probe = productReachProbe(sandboxSetting);
  if (isCommand && commandDirectoriesReachProductHome(request, directory, homes, probe)) {
    return true;
  }
  if (reachesProductPastGate(toolName, normalizedArgs, definition, directory, homes, probe)) {
    return true;
  }
  return requestPathsReachProductHome(request, normalizedArgs, directory, homes, probe);
}

/**
 * Shared unconditional policy deny check for hosted CLI harness approvals.
 * Enforces MODEL_NEVER, non-owner read-only boundary (`turnInputParty`),
 * owner `never-run` rules, and `reachesProductPastGate` across every mode,
 * YOLO included.
 */
export function createHostedHarnessPolicyDenyCheck(
  options: HostedHarnessPolicyDenyOptions = {},
): (request: HostedHarnessApprovalRequest) => string | undefined {
  return (request) => {
    const modelNever = findModelNeverMatch(request);
    if (modelNever !== undefined) {
      return `Refused by GoodVibes policy (MODEL_NEVER): models may never execute "${modelNever}" in any permission mode.`;
    }
    const party = turnInputParty();
    if (party.party !== 'owner' && party.madeFor === undefined && !isLikelyReadOnlyRequest(request)) {
      return 'Refused by GoodVibes policy: non-owner turns stay read-only in every permission mode, YOLO included.';
    }
    if (effectiveApprovalKind(request) === 'command') {
      const unverifiable = extractHarnessCommandInfo(request).unverifiableReason;
      if (unverifiable !== undefined) {
        return `Refused by GoodVibes policy: ${unverifiable}, so this command cannot be verified safely.`;
      }
    }
    const normalizedArgs = normalizeHarnessApprovalRequestArgs(request);
    // Union project-scoped rules from workspaceRoot (authoritative), request.cwd, and normalized working_dir/cwd
    // so a model-supplied directory can never bypass workspaceRoot's or target directory's never-run rules.
    const ruleDirectories: Array<string | undefined> = [];
    const addRuleDir = (dir: unknown): void => {
      if (typeof dir === 'string' && dir.trim().length > 0 && !ruleDirectories.includes(dir)) {
        ruleDirectories.push(dir);
      }
    };
    addRuleDir(options.workspaceRoot);
    addRuleDir(request.cwd);
    addRuleDir(normalizedArgs['working_dir']);
    addRuleDir(normalizedArgs['cwd']);
    if (ruleDirectories.length === 0) ruleDirectories.push(undefined);
    const policyDirectory = options.workspaceRoot || request.cwd;
    const patterns = collectNeverRunPatterns(options, ruleDirectories);
    if (patterns.length > 0) {
      const { toolName, definition } = canonicalizeHarnessGateTarget(request);
      const texts = callShellTexts(toolName, normalizedArgs, definition);
      const match = neverRunMatchIn(texts, patterns, request.cwd || options.workspaceRoot);
      if (match) {
        return `Your never-run rule "${match.rule}" refuses this call: ${match.why} (${match.command}). It applies in every permission mode, YOLO included.`;
      }
    }
    // For command requests, `normalizedArgs['working_dir']` already carries `request.cwd`, so passing
    // `policyDirectory` keeps `workspaceRoot` as the baseline directory while still resolving relative
    // scripts against `request.cwd` AND catching `request.cwd` pointing into a GoodVibes home.
    const reachDirectory = effectiveApprovalKind(request) === 'command'
      ? policyDirectory
      : (request.cwd || options.workspaceRoot);
    if (requestReachesProductPastGate(request, normalizedArgs, reachDirectory, options.sandboxEnabled?.())) {
      return 'Refused by GoodVibes policy: this call reaches GoodVibes programs or home state past the gate and cannot be auto-approved in any mode.';
    }
    return options.extraCheck?.(request);
  };
}

/**
 * Create a single `HostedHarnessApprovalHandler` that enforces GoodVibes's
 * interactive permission mode or Fleet autonomous admission consistently
 * across every hosted CLI harness.
 */
export function createHostedHarnessApprovalHandler(
  options: HostedHarnessApprovalRouterOptions,
): HostedHarnessApprovalHandler {
  return async (
    request: HostedHarnessApprovalRequest,
    signal: AbortSignal,
  ): Promise<HostedHarnessApprovalDecision> => {
    if (signal.aborted) {
      return { approved: false, reason: 'Approval request was cancelled.' };
    }

    const hardDeny = options.checkPolicyDeny?.(request);
    if (hardDeny !== undefined) {
      return { approved: false, reason: hardDeny };
    }
    if (effectiveApprovalKind(request) === 'command') {
      const unverifiable = extractHarnessCommandInfo(request).unverifiableReason;
      if (unverifiable !== undefined) {
        return {
          approved: false,
          reason: `Refused by GoodVibes policy: ${unverifiable}, so this command cannot be verified safely.`,
        };
      }
    }

    const party = turnInputParty();
    const otherPartyMutating = party.party !== 'owner' && !isLikelyReadOnlyRequest(request);
    // Strangers / channel guests with no owner-brokered member chat stay strictly read-only everywhere.
    if (otherPartyMutating && party.madeFor === undefined) {
      return {
        approved: false,
        reason: 'Refused by GoodVibes policy: non-owner turns stay read-only in every permission mode, YOLO included.',
      };
    }

    const normalizedArgs = normalizeHarnessApprovalRequestArgs(request);
    const reachesProduct = requestReachesProductPastGate(request, normalizedArgs, request.cwd);
    if (party.party !== 'owner' && reachesProduct) {
      return {
        approved: false,
        reason: 'Refused by GoodVibes policy: this call reaches GoodVibes programs or home state past the gate and cannot be auto-approved in any mode.',
      };
    }

    if (options.mode === 'autonomous') {
      if (otherPartyMutating) {
        return {
          approved: false,
          reason: 'Refused by GoodVibes policy: non-owner turns stay read-only in autonomous mode.',
        };
      }
      if (reachesProduct) {
        return {
          approved: false,
          reason: 'Refused by GoodVibes policy: this call reaches GoodVibes programs or home state past the gate and cannot be auto-approved in any mode.',
        };
      }
      if (!options.evaluateAutonomous) {
        return {
          approved: false,
          reason: 'Autonomous harness approval failed closed: no Jev or policy evaluator is configured.',
        };
      }
      const outcome = await options.evaluateAutonomous(request, signal);
      if (outcome.action === 'allow') {
        return {
          approved: true,
          ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        };
      }
      return {
        approved: false,
        reason: outcome.reason ?? 'Autonomous policy requires human confirmation, which is unavailable for background Fleet harnesses.',
      };
    }

    const permissionMode = options.getPermissionMode?.() ?? 'ask-me';

    // Non-owner turns (including member chats) never auto-approve mutating actions in yolo or just-vibes.
    if (otherPartyMutating && (permissionMode === 'yolo' || permissionMode === 'just-vibes')) {
      return {
        approved: false,
        reason: `Refused by GoodVibes policy: non-owner turns stay read-only in ${permissionMode} mode.`,
      };
    }

    if (permissionMode === 'yolo') {
      if (options.evaluateAutonomous) {
        const outcome = await options.evaluateAutonomous(request, signal);
        if (outcome.action === 'allow' && !reachesProduct) {
          return {
            approved: true,
            ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
            ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          };
        }
        if (outcome.action === 'deny') {
          return { approved: false, reason: outcome.reason };
        }
        // outcome.action === 'ask' or reachesProduct: fall through to interactive user prompt (never auto-approve).
      } else {
        if (!reachesProduct) {
          return {
            approved: true,
            scope: 'once',
            reason: `Allowed by active GoodVibes permission mode (${permissionMode}).`,
          };
        }
        // Reaches past the gate: never short-circuit in YOLO; fall through to askUser / fail closed.
      }
    }

    if (permissionMode === 'just-vibes') {
      if (reachesProduct) {
        return {
          approved: false,
          reason: 'Refused by GoodVibes policy: this call reaches GoodVibes programs or home state past the gate and cannot be auto-approved in any mode.',
        };
      }
      if (options.evaluateAutonomous) {
        const outcome = await options.evaluateAutonomous(request, signal);
        if (outcome.action === 'allow') {
          return {
            approved: true,
            ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
            ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
          };
        }
        if (outcome.action === 'deny') {
          return { approved: false, reason: outcome.reason };
        }
        return {
          approved: false,
          reason: outcome.reason
            ? `Held for owner review in just-vibes mode: ${outcome.reason}`
            : 'Held for owner review in just-vibes mode.',
        };
      }
      return {
        approved: false,
        reason: 'Held for owner review in just-vibes mode.',
      };
    }

    if (permissionMode === 'plan') {
      if (!isLikelyReadOnlyRequest(request)) {
        return {
          approved: false,
          reason: 'Refused in plan mode: mutating commands and edits are disabled.',
        };
      }
      if (options.evaluateAutonomous) {
        const outcome = await options.evaluateAutonomous(request, signal);
        if (outcome.action === 'allow' && !reachesProduct) {
          return {
            approved: true,
            scope: outcome.scope ?? 'once',
            reason: outcome.reason ?? 'Read-only inspection allowed in plan mode.',
          };
        }
        if (outcome.action === 'deny') {
          return { approved: false, reason: outcome.reason };
        }
        // outcome.action === 'ask' or reachesProduct: fall through to interactive user prompt.
      } else if (!reachesProduct) {
        return { approved: true, scope: 'once', reason: 'Read-only inspection allowed in plan mode.' };
      }
    }

    if (permissionMode === 'jev-decides' && options.evaluateAutonomous) {
      const outcome = await options.evaluateAutonomous(request, signal);
      if (outcome.action === 'allow' && !reachesProduct) {
        return {
          approved: true,
          ...(outcome.scope !== undefined ? { scope: outcome.scope } : {}),
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        };
      }
      if (outcome.action === 'deny') {
        return { approved: false, reason: outcome.reason };
      }
      // outcome.action === 'ask' or reachesProduct: fall through to interactive user prompt
    }

    if (!options.askUser) {
      return {
        approved: false,
        reason: `Interactive approval required (${permissionMode}) but no terminal approval prompt is attached.`,
      };
    }

    return options.askUser(request, signal);
  };
}
