/**
 * What an answer for the session, the workspace or always covers: never more than the user saw.
 *
 * A command is kept by its first two words where those are harmless, otherwise as exactly that command;
 * a web page by its site; a file by its real path; a step on a page by its button or field and the site; any other tool by
 * its target, or by the tool where it has none.
 * What runs on an SSH host is kept for that host.
 */

import { createHash } from 'node:crypto';
import { shortTitle, type CallHost } from '@goodvibes/contracts';
import { homedir } from 'node:os';
import { relative } from 'node:path';
import { isLongNumber } from '@goodvibes/redaction';
import { escapesRelative, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { isSafeRememberedCommandPrefix } from './command-expansion.ts';
import { extractInlineCodeForTool } from './inline-code-inspection.ts';
import type { PolicyRequest } from './policy-types.ts';
import {
  extractCommandCandidatesFromRawInput,
  extractRawInputPaths,
  hasMalformedRawInputCommands,
  normalizeCandidatePath,
} from './product-reach.ts';
import { inputWithPaths, ownsItsInput } from './tool-input.ts';
import { canonicalizeWorkspaceRoot, isPlainCommand, matchRulesFromList, placeOfPath, validateAllowPathPrefix } from './remembered-rules.ts';

export interface KeptAnswer {
  /** What it covers, in the words of the card. */
  readonly covers: string;
  /** The same for the list of saved rules, where the command itself isn't shown beside it. */
  readonly listedAs?: string | undefined;
  readonly commandPrefix?: string | undefined;
  readonly pathPrefix?: string | undefined;
  /** Stands for exactly one command, site, file or target. */
  readonly matchKey?: string | undefined;
  /** The address of the SSH host the command runs on, the only one it counts for. */
  readonly host?: string | undefined;
}

const MAX_COVERS_CHARS = 160;
const MAX_INPUT_DEPTH = 8;

/** What a call writes, says or looks for, not what it acts on. */
const CONTENT_FIELDS: ReadonlySet<string> = new Set([
  'text', 'body', 'content', 'contents', 'message', 'html', 'markdown', 'title', 'subject', 'description', 'caption',
  'query', 'q', 'prompt', 'comment', 'note', 'notes', 'summary', 'reason', 'instructions', 'details',
]);

/** The change itself, where the file it is made in is known. */
const FILE_CHANGE_FIELDS: ReadonlySet<string> = new Set([
  'oldstring', 'newstring', 'oldtext', 'newtext', 'oldstr', 'newstr', 'patch', 'diff', 'changes', 'edits', 'replaceall',
]);

/** How a call is carried out. */
const MANNER_FIELDS: ReadonlySet<string> = new Set([
  'timeout', 'timeoutms', 'maxresults', 'maxtokens', 'limit', 'offset', 'verbosity', 'isolatenetwork', 'requiresandbox',
  'runinbackground',
]);

/** The command, and what is kept along with it. */
const COMMAND_FIELDS: ReadonlySet<string> = new Set(['command', 'cmd', 'argv', 'args', 'script', 'cmdbase64', 'commands', 'env', 'stdin']);

const SENDING_FIELDS: ReadonlySet<string> = new Set(['text', 'body', 'content', 'contents', 'message', 'html']);
const URL_FIELDS: ReadonlySet<string> = new Set(['url', 'uri', 'href', 'link']);

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function plainName(field: string): string {
  return field.toLowerCase().replace(/[-_]/g, '');
}

function matchKeyOf(kind: string, value: unknown): string {
  return `same_${createHash('sha256').update(JSON.stringify([kind, value])).digest('hex').slice(0, 40)}`;
}

function shorten(words: string, maxChars = MAX_COVERS_CHARS): string {
  return shortTitle(words.replace(/\s+/g, ' ').trim(), maxChars);
}

export function commandsOf(req: PolicyRequest): readonly string[] {
  return [...new Set(
    [...(req.command ? [req.command] : []), ...extractCommandCandidatesFromRawInput(req.rawInput, req.command)]
      .map((command) => command.trim())
      .filter(Boolean),
  )];
}

/** The part of the input that says what the call acts on. */
function targetOf(value: unknown, paths: ReadonlySet<string>, depth = 0): unknown {
  if (depth > MAX_INPUT_DEPTH) return JSON.stringify(value);
  if (typeof value === 'string') {
    const text = value.trim();
    return text && !paths.has(text) ? text : undefined;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || isLongNumber(value)) return value;
  if (Array.isArray(value)) {
    const items = value.map((item) => targetOf(item, paths, depth + 1)).filter((item) => item !== undefined);
    return items.length > 0 ? items : undefined;
  }
  if (!isRecord(value)) return undefined;
  const fields: Array<readonly [string, unknown]> = [];
  for (const [field, raw] of Object.entries(value)) {
    const name = plainName(field);
    if (MANNER_FIELDS.has(name)) continue;
    if (CONTENT_FIELDS.has(name) && !isRecord(raw)) continue;
    if (FILE_CHANGE_FIELDS.has(name) && paths.size > 0) continue;
    if (name === 'method' && typeof raw === 'string' && /^(?:get|head)$/i.test(raw)) continue;
    const target = targetOf(raw, paths, depth + 1);
    if (target !== undefined) fields.push([field, target]);
  }
  return fields.length > 0 ? Object.fromEntries(fields.sort(([a], [b]) => (a < b ? -1 : 1))) : undefined;
}

function siteOf(req: PolicyRequest, target: unknown): string | undefined {
  if (req.riskClass !== 'network' || !isRecord(target)) return undefined;
  if (Object.keys(req.rawInput ?? {}).some((field) => SENDING_FIELDS.has(plainName(field)))) return undefined;
  const [only, ...others] = Object.entries(target);
  if (!only || others.length > 0 || !URL_FIELDS.has(plainName(only[0])) || typeof only[1] !== 'string') return undefined;
  try {
    const url = new URL(only[1]);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : undefined;
  } catch {
    return undefined;
  }
}

function filesOf(req: PolicyRequest): { readonly given: ReadonlySet<string>; readonly full: readonly string[] } {
  const extracted = extractRawInputPaths(inputWithPaths(req));
  const given = new Set(
    [...(req.targetPaths ?? []), ...extracted.paths, ...extracted.directoryGrantPaths].map((path) => path.trim()).filter(Boolean),
  );
  const home = process.env['HOME']?.trim() || homedir();
  const folder = extracted.workingDirs[0]
    ? normalizeCandidatePath(extracted.workingDirs[0], req.workspaceRoot, home) ?? req.workspaceRoot
    : req.workspaceRoot;
  const full = new Set([...given].map((path) => {
    const place = placeOfPath(req, path);
    return normalizeCandidatePath(place, folder, home) ?? place;
  }));
  return { given, full: [...full].sort() };
}

function followLinks(path: string): string {
  try {
    return resolvePathThroughSymlinks(path);
  } catch {
    return path;
  }
}

function fileWords(req: PolicyRequest, paths: readonly string[]): string {
  const { lex, real } = canonicalizeWorkspaceRoot(req.workspaceRoot);
  const shown = paths.slice(0, 3).map((path) =>
    [lex, real].map((root) => relative(root, path)).find((inside) => inside && !escapesRelative(inside)) ?? path);
  const more = paths.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

/** A value as JSON, the same in whatever order its fields were written. */
function inOneOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inOneOrder);
  if (!isRecord(value) || isLongNumber(value)) return value;
  return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([field, raw]) => [field, inOneOrder(raw)]);
}

/** The call with everything it is given. */
function wholeCall(req: PolicyRequest): KeptAnswer {
  const given = Object.entries(req.rawInput ?? {}).map(([field, value]) => `${field} ${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return { matchKey: matchKeyOf('whole', inOneOrder(req.rawInput)), covers: shorten(`exactly ${req.toolName} with ${given.join(', ')}`) };
}

/**
 * Exactly what this request does, as something a later request can be compared with. `needsUser`: only the user can
 * confirm it, so what it says and how it is carried out belong to it.
 */
export function sameThing(req: PolicyRequest, deletes: readonly string[], needsUser = false): KeptAnswer {
  if (needsUser && !isKeptAsWhole(req)) return wholeCall(req);
  if (req.rawCommandUnverifiable || hasMalformedRawInputCommands(req)) {
    return {
      matchKey: matchKeyOf('call', [req.command ?? null, req.rawInput ?? null, req.summary]),
      covers: 'exactly this call',
      listedAs: shorten(`exactly: ${req.summary}`),
    };
  }
  const commands = commandsOf(req);
  const code = extractInlineCodeForTool(req.toolName, req.rawInput);
  if (commands.length > 0 || code.length > 0) {
    return {
      matchKey: matchKeyOf('command', [commands, code, req.rawInput?.['env'] ?? null, req.rawInput?.['stdin'] ?? null, deletes]),
      covers: commands.length === 0 ? 'exactly this code' : commands.length === 1 ? 'exactly this command' : 'exactly these commands',
      listedAs: shorten(`exactly: ${commands.length > 0 ? commands.join(' | ') : req.summary}`),
    };
  }
  if (req.actsOn) return { matchKey: matchKeyOf('acts', req.actsOn.id), covers: shorten(req.actsOn.words) };
  const files = filesOf(req);
  const target = targetOf(req.rawInput, files.given);
  const site = files.full.length === 0 ? siteOf(req, target) : undefined;
  if (site) return { matchKey: matchKeyOf('site', site), covers: site };
  const matchKey = matchKeyOf('target', [files.full.map((path) => [path, followLinks(path)]), target ?? null, deletes]);
  if (deletes.length > 0) {
    const more = deletes.length > 3 ? ` and ${deletes.length - 3} more` : '';
    return { matchKey, covers: `${shorten(`deleting ${deletes.slice(0, 3).join(', ')}`, MAX_COVERS_CHARS - more.length)}${more}` };
  }
  const parts = [
    ...(files.full.length > 0 ? [fileWords(req, files.full)] : []),
    ...(isRecord(target)
      ? Object.entries(target).map(([field, value]) => `${field} ${typeof value === 'string' ? value : JSON.stringify(value)}`)
      : []),
  ];
  if (parts.length === 0) return { matchKey, covers: `every use of ${req.toolName}` };
  return { matchKey, covers: shorten(target === undefined ? parts.join(', ') : `${req.toolName} with ${parts.join(', ')}`) };
}

/** Whether an answer kept for this request holds for this alone, and not also for one that says or writes something else. */
export function isKeptAsWhole(req: PolicyRequest): boolean {
  if (req.rawCommandUnverifiable || hasMalformedRawInputCommands(req)) return true;
  if (commandsOf(req).length > 0 || extractInlineCodeForTool(req.toolName, req.rawInput).length > 0) return false;
  const isWhole = (value: unknown, depth = 0): boolean => {
    if (depth > MAX_INPUT_DEPTH || typeof value !== 'object' || value === null) return true;
    if (Array.isArray(value)) return value.every((item) => isWhole(item, depth + 1));
    return Object.entries(value).every(([field, raw]) => {
      const name = plainName(field);
      return !MANNER_FIELDS.has(name) && !CONTENT_FIELDS.has(name) && !FILE_CHANGE_FIELDS.has(name) && !URL_FIELDS.has(name)
        && name !== 'method' && isWhole(raw, depth + 1);
    });
  };
  return isWhole(req.rawInput);
}

/** With which words a saved rule can allow a command. None for one that can do anything, such as `curl`, or that is several in one. */
export function wordsForRule(command: string): string | undefined {
  const plain = command.trim();
  if (!isPlainCommand(plain)) return undefined;
  const words = plain.split(/\s+/);
  return [words[0]!, words.slice(0, 2).join(' ')].find((start) => `${plain} `.startsWith(`${start} `) && isSafeRememberedCommandPrefix(start));
}

/** The first two words of a command, or the path of a file, where that says it all. */
function byWordsOrPath(req: PolicyRequest): KeptAnswer | undefined {
  const commands = commandsOf(req);
  if (commands.length > 0) {
    const words = commands[0]!.split(/\s+/);
    const commandPrefix = words.slice(0, 2).join(' ');
    return commands.length === 1
      && req.riskClass === 'exec'
      && words.length >= 2
      && !words[1]!.startsWith('-')
      && !/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(words[0]!)
      && isPlainCommand(commands[0]!)
      && isSafeRememberedCommandPrefix(commandPrefix)
      ? { commandPrefix, covers: `commands that start with "${commandPrefix}"` }
      : undefined;
  }
  if (req.riskClass !== 'write') return undefined;
  const { full } = filesOf(req);
  const [path, ...others] = full;
  if (!path || others.length > 0) return undefined;
  const valid = validateAllowPathPrefix(path, req.workspaceRoot, 'workspace', process.env['HOME']?.trim() || homedir());
  return valid.ok ? { pathPrefix: valid.realPrefix, covers: fileWords(req, [path]) } : undefined;
}

/**
 * Whether the tool of a plugin or an MCP server is told more than a command and how to run it, such as the host it is for.
 * What is kept of such a call is its command alone.
 */
function isSentSomewhere(req: PolicyRequest): boolean {
  const commands = new Set(commandsOf(req));
  if (!ownsItsInput(req) || commands.size === 0 || req.rawCommandUnverifiable || hasMalformedRawInputCommands(req)) return false;
  const others = Object.entries(req.rawInput ?? {}).filter(([field]) => !COMMAND_FIELDS.has(plainName(field)));
  return targetOf(Object.fromEntries(others), commands) !== undefined;
}

/**
 * What a longer answer to the card for this request covers, and with `host` only there.
 * A card a fixed rule caused is kept as exactly this, so the rule still speaks up about anything else.
 */
export function keptAnswerFor(
  req: PolicyRequest,
  cause: { readonly fixedRule: boolean; readonly deletes: readonly string[]; readonly needsUser?: boolean | undefined },
  host?: CallHost,
): KeptAnswer {
  const answer = keptAnywhere(req, cause);
  const { covers, listedAs } = answer;
  if (!host) {
    if (cause.needsUser || !isSentSomewhere(req)) return answer;
    const what = answer.commandPrefix !== undefined || commandsOf(req).length > 1 ? 'them' : 'it';
    return { ...answer, covers: `${covers}, wherever a call sends ${what}` };
  }
  const there = `on ${shorten(host.name)}`;
  return { ...answer, host: host.address, covers: `${covers} ${there}`, listedAs: listedAs && `${there} ${listedAs}` };
}

function keptAnywhere(req: PolicyRequest, cause: Parameters<typeof keptAnswerFor>[1]): KeptAnswer {
  const same = sameThing(req, cause.deletes, cause.needsUser);
  if (cause.fixedRule || cause.needsUser || cause.deletes.length > 0) return same;
  const wider = byWordsOrPath(req);
  if (!wider) return same;
  const isFoundAgain = (['always', 'workspace'] as const).every((scope) => matchRulesFromList(
    [{ ...wider, scope, action: 'allow' as const, toolName: req.toolName, workspaceRoot: req.workspaceRoot }],
    req,
  ) !== undefined);
  return isFoundAgain ? wider : same;
}
