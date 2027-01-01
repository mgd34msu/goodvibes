/**
 * The single requests and rules around a conversation with OpenCode: what a level allows, the models,
 * what a message carries, answers to OpenCode's requests, steering, rewinding, and which OpenCode runs.
 */
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { firstChars, unrefTimer, type AttachmentRecord, type AutonomyLevel } from '@goodvibes/contracts';
import {
  attachedImages,
  doneOrAborted,
  isFullAccessLevel,
  isNonOwnerTurn,
  isRateLimitOrQuotaError,
  partitionWorkspaceBinds,
  sessionAutonomyLevel,
  SteerNotPossibleError,
  thinkingOption,
  type DriverModelInfo,
  type DriverSessionOptions,
  type DriverTurnUsage,
  type DriverUsageLimits,
  type DriverUsageWindow,
  type ModelOption,
} from '@goodvibes/driver-core';
import { readBoundedJsonStrict, readBoundedTextStrict } from '@goodvibes/sandbox';
import { markOf } from './message-ownership.ts';

export type OpenCodeControlFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A running server, and what every request to it carries. */
export interface OpenCodeServer {
  readonly baseClean: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly fetchImpl: OpenCodeControlFetchLike;
  /** Aborted when the server is gone. Only one that GoodVibes started has it: that is waited for as long as it runs. */
  readonly ended?: AbortSignal | undefined;
}

/** For what nobody should wait for, or what is sent again. */
export const OPENCODE_REQUEST_TIMEOUT_MS = 5_000;
/** How long OpenCode has to end a stopped reply; after that its server is ended. */
export const OPENCODE_STOP_LIMIT_MS = 10_000;
/** And how long a server that goes on without GoodVibes has when nobody waits any more. */
export const OPENCODE_LAST_STOP_MS = 2_000;
/** How often a server that is ending a reply is asked whether it has. */
export const OPENCODE_STOP_CHECK_MS = 200;
/** JavaScript has no longer texts. */
const LONGEST_TEXT = 2 ** 29 - 24;
const MAX_MODELS_JSON_BYTES = 8 * 1024 * 1024;
const MAX_SMALL_JSON_BYTES = 64 * 1024;
const MAX_REASON_CHARS = 300;
/** How often a card comes back when OpenCode did not take the answer given on it. */
const MAX_CARD_REPEATS = 5;
/** How long until an answer is sent again when OpenCode could not be reached. */
const REPLY_AGAIN_MS = 1_000;
/** How long a server the user runs can be silent before it counts as out of reach. */
const ANSWER_LIMIT_MS = 60_000;
const FIRST_OPENING_LIMIT_MS = 5_000;
/** A server that starts is asked again after this, and has twice as long for each further answer. */
const READY_CHECK_MS = 100;
const FIRST_READY_ANSWER_MS = 500;
const MAX_SEEN_PART_TEXT_ENTRIES = 128;
const MAX_SEEN_PART_PREFIX_BYTES = 64 * 1024;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/**
 * Waits until `signal`, or until a server GoodVibes started has ended. Without either, for a server the user
 * runs, it goes on for as long as something comes.
 */
export function requestOpenCode(
  server: OpenCodeServer,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  options: { readonly body?: unknown; readonly signal?: AbortSignal | undefined } = {},
): Promise<Response> {
  const { ended } = server;
  const send = (signal: AbortSignal): Promise<Response> => {
    // The signal is the limit; Bun's own would end a command of the user's that is quiet for five minutes.
    const request: RequestInit & { readonly timeout: false } = {
      method,
      redirect: 'error',
      timeout: false,
      headers: server.headers,
      signal,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    };
    return server.fetchImpl(`${server.baseClean}${path}`, request);
  };
  const until = options.signal && ended ? AbortSignal.any([options.signal, ended]) : options.signal ?? ended;
  return until ? send(until) : untilSilent(send);
}

/** Gives a request up once nothing of its answer has come for a while. */
async function untilSilent(send: (signal: AbortSignal) => Promise<Response>): Promise<Response> {
  const silent = new AbortController();
  const timer = setTimeout(() => {
    silent.abort(new Error(`OpenCode has not answered for ${ANSWER_LIMIT_MS / 1_000} seconds.`));
  }, ANSWER_LIMIT_MS);
  unrefTimer(timer);
  let response: Response;
  try {
    response = await send(silent.signal);
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
  timer.refresh();
  if (!response.body) {
    clearTimeout(timer);
    return response;
  }
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform: (chunk, out) => {
      timer.refresh();
      out.enqueue(chunk);
    },
    flush: () => { clearTimeout(timer); },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** Encode `x-opencode-directory` safely for Fetch ByteString headers (ASCII stays verbatim; non-ASCII/control bytes percent-encode). */
export function encodeOpenCodeDirectoryHeader(cwd: string): string {
  return /[^\x20-\x7E]/.test(cwd) ? encodeURIComponent(cwd) : cwd;
}

/** Gives up a body nobody reads; the connection would stay taken otherwise. */
export async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/** Why the server turned a request down, in short. */
export async function refusalOf(response: Response): Promise<string> {
  const said = await readBoundedTextStrict(response, MAX_SMALL_JSON_BYTES, 'OpenCode answer').catch(() => '');
  let message = said.trim();
  try {
    const body = asRecord(JSON.parse(message));
    message = text(body?.['message']) ?? text(asRecord(body?.['data'])?.['message']) ?? message;
  } catch {
    // Not JSON: the text says it itself.
  }
  const shown = firstChars(message.replace(/\s+/g, ' '), MAX_REASON_CHARS);
  return shown ? `HTTP ${response.status}: ${shown}` : `HTTP ${response.status}`;
}

/** The error of a reply that OpenCode ended with one. */
export function openCodeTurnFailure(detail: string): Error {
  return new Error(
    `${isRateLimitOrQuotaError(detail) ? 'OpenCode rate/quota limit reached: ' : ''}OpenCode could not answer: ${detail}`,
  );
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => { unrefTimer(setTimeout(resolve, ms)); });
}

/**
 * For a request that is made again when it is given up. A connection can hang because the network it was
 * opened over is gone; a new one then gets through.
 */
export function withAnswerLimit(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(ANSWER_LIMIT_MS)]);
}

/**
 * For opening a stream of events again: a server that is just starting can take a request and never answer
 * it. Each further try has longer, so that a slow server gets through as well.
 */
export function withOpeningLimit(signal: AbortSignal, failedBefore: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(Math.min(ANSWER_LIMIT_MS, FIRST_OPENING_LIMIT_MS * 2 ** failedBefore))]);
}

/** How long to wait before a stream of events is opened again, the first time and each further time. */
export function reopenDelayMs(attempt: number): number {
  return Math.min(1_000, 50 * 2 ** (attempt - 1));
}

export function encodeSafePathSegment(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.includes('/')
    || trimmed.includes('\\')
    || /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid OpenCode ${label}: unsafe path segment`);
  }
  return encodeURIComponent(trimmed);
}

// ---------------------------------------------------------------------------
// What a level allows
// ---------------------------------------------------------------------------

export interface OpenCodePermissionRule {
  readonly permission: string;
  readonly pattern: string;
  readonly action: 'allow' | 'ask' | 'deny';
}

/** Whether the rules a session has end with these, which decides as much as adding them once more: the last that fits counts. */
export function endsWithRules(kept: unknown, rules: readonly OpenCodePermissionRule[]): boolean {
  if (!Array.isArray(kept) || kept.length < rules.length) return false;
  const last: readonly unknown[] = rules.length > 0 ? kept.slice(-rules.length) : [];
  return rules.every(({ permission, pattern, action }, at) => {
    const rule = asRecord(last[at]);
    return rule?.['permission'] === permission && rule['pattern'] === pattern && rule['action'] === action;
  });
}

export interface OpenCodePolicy {
  /** Nothing may be changed: the level is Off, or a channel wrote the message. */
  readonly isReadOnly: boolean;
  readonly isNonOwner: boolean;
  readonly level: AutonomyLevel;
  readonly editAllowed: boolean;
  /** The folders beside the working folder that may be used without asking, as OpenCode's patterns. */
  readonly extraFolders: readonly string[];
}

const COMMAND_NAMES = ['bash'] as const;
const EDIT_NAMES = ['edit', 'write', 'patch', 'multiedit'] as const;
const WEB_NAMES = ['webfetch', 'websearch', 'codesearch'] as const;
const FREE_NAMES = ['read', 'glob', 'grep', 'lsp', 'question', 'todowrite', 'task', 'skill'] as const;
/** The tools of MCP servers are called `<server>_<tool>`. */
const SERVER_TOOL_NAMES = '*_*';
const PLAN_FILES = '.opencode/plans/*.md';

const rule = (action: OpenCodePermissionRule['action'], permission: string, pattern = '*'): OpenCodePermissionRule =>
  ({ permission, pattern, action });

/**
 * OpenCode gives a helper only the denies among its parent's rules (and those on other folders). So what
 * is asked about is denied first and asked after it: the parent asks, and its helper cannot go further.
 */
const asked = (permission: string, pattern = '*'): readonly OpenCodePermissionRule[] =>
  [rule('deny', permission, pattern), rule('ask', permission, pattern)];

/** The rules of a session, for OpenCode 1; the last one that matches a request decides. */
export function buildOpenCodePermissionRules(
  sessionOpts: DriverSessionOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OpenCodePolicy & { readonly permission: readonly OpenCodePermissionRule[] } {
  const isNonOwner = isNonOwnerTurn(sessionOpts.turnInputParty, env);
  const level = sessionAutonomyLevel(sessionOpts);
  const folders = partitionWorkspaceBinds(
    sessionOpts.cwd,
    sessionOpts.additionalWorkspaceRoots,
    sessionOpts.readOnlyWorkspaceRoots,
  );
  const policy: OpenCodePolicy = {
    isReadOnly: isNonOwner || level === 'off',
    isNonOwner,
    level,
    editAllowed: !isNonOwner && level === 'medium' && !folders.primaryReadOnly,
    // A path with a wildcard in it would open other folders as well; OpenCode has no way to escape one.
    extraFolders: [...folders.rwRoots, ...(sessionOpts.workingCopiesDir ? [sessionOpts.workingCopiesDir] : [])]
      .filter((folder) => !/[*?]/.test(folder))
      .map((folder) => `${folder.replace(/[\\/]+$/, '')}/*`),
  };
  return { ...policy, permission: permissionRules(policy) };
}

function permissionRules({ isNonOwner, level, editAllowed, extraFolders }: OpenCodePolicy): readonly OpenCodePermissionRule[] {
  if (isNonOwner) {
    return [
      ...asked('*'),
      ...[...COMMAND_NAMES, ...EDIT_NAMES, ...WEB_NAMES, 'external_directory'].map((name) => rule('deny', name)),
    ];
  }
  if (isFullAccessLevel(level)) {
    // Named as well, because a helper takes over the rules on other folders and nothing else of these.
    return [rule('allow', '*'), rule('allow', 'external_directory')];
  }
  return [
    // A deny of `*` would leave a helper without any tool, reading included.
    ...asked(SERVER_TOOL_NAMES),
    rule('ask', '*'),
    ...FREE_NAMES.map((name) => rule('allow', name)),
    ...asked('read', '*.env'),
    ...asked('read', '*.env.*'),
    rule('allow', 'read', '*.env.example'),
    ...[...COMMAND_NAMES, ...WEB_NAMES, 'doom_loop', 'external_directory'].flatMap((name) => asked(name)),
    ...extraFolders.map((folder) => rule('allow', 'external_directory', folder)),
    ...editRules(level, editAllowed),
  ];
}

function editRules(level: AutonomyLevel, editAllowed: boolean): readonly OpenCodePermissionRule[] {
  if (level === 'off') return [...EDIT_NAMES.map((name) => rule('deny', name)), rule('allow', 'edit', PLAN_FILES)];
  return editAllowed
    ? EDIT_NAMES.map((name) => rule('allow', name))
    : EDIT_NAMES.flatMap((name) => asked(name));
}

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/** `provider/model`; the model's own name can hold further slashes. */
export function splitOpenCodeModel(model: string): { readonly providerID?: string; readonly modelID: string } {
  const slash = model.indexOf('/');
  return slash > 0 && slash < model.length - 1
    ? { providerID: model.slice(0, slash), modelID: model.slice(slash + 1) }
    : { modelID: model };
}

/** By provider and then by model, as a list grouped by provider shows them. */
export function sortOpenCodeModels(models: readonly DriverModelInfo[]): readonly DriverModelInfo[] {
  const group = (model: DriverModelInfo): string => model.providerName ?? model.providerId ?? '';
  return [...models].sort((a, b) =>
    group(a).localeCompare(group(b)) || a.displayName.localeCompare(b.displayName) || a.id.localeCompare(b.id));
}

/** The models of every provider the user is signed in to inside OpenCode 1. */
export async function listOpenCodeModels(server: OpenCodeServer): Promise<readonly DriverModelInfo[]> {
  const response = await requestOpenCode(server, 'GET', '/config/providers');
  if (!response.ok) throw new Error(`OpenCode did not list its models (${await refusalOf(response)}).`);
  const body = asRecord(await readBoundedJsonStrict(response, MAX_MODELS_JSON_BYTES, 'OpenCode'));
  const providers = Array.isArray(body?.['providers']) ? body['providers'] : [];
  return sortOpenCodeModels(providers.flatMap((entry: unknown) => modelsOfProvider(asRecord(entry))));
}

export function modelsOfProvider(provider: Readonly<Record<string, unknown>> | null): readonly DriverModelInfo[] {
  const providerId = text(provider?.['id']);
  if (!providerId) return [];
  const providerName = text(provider?.['name']);
  const listed = provider?.['models'];
  const entries: ReadonlyArray<readonly [string | undefined, unknown]> = Array.isArray(listed)
    ? listed.map((model: unknown) => [undefined, model] as const)
    : Object.entries(asRecord(listed) ?? {});
  return entries.flatMap(([key, value]) => {
    const model = asRecord(value);
    const id = text(model?.['id']) ?? key;
    if (!model || !id) return [];
    return [{
      id: `${providerId}/${id}`,
      displayName: text(model['name']) ?? id,
      providerId,
      ...(providerName ? { providerName } : {}),
      ...contextWindowOf(model),
      options: variantOption(Object.keys(asRecord(model['variants']) ?? {})),
    }];
  });
}

/** OpenCode writes 0 for a model whose size it does not know. */
export function contextWindowOf(model: Readonly<Record<string, unknown>>): { readonly contextWindow?: number } {
  const tokens = asRecord(model['limit'])?.['context'];
  return typeof tokens === 'number' && tokens > 0 ? { contextWindow: tokens } : {};
}

/** The choice that leaves the variant to OpenCode, which does not say which one it takes. */
export const LEFT_TO_OPENCODE = 'default';

/** The variants of a model, which are its thinking levels. */
export function variantOption(variants: readonly string[]): readonly ModelOption[] {
  return variants.length > 0 ? thinkingOption([LEFT_TO_OPENCODE, ...variants], { default: LEFT_TO_OPENCODE }) : [];
}

/** What the turn has used, with one more request to the model. OpenCode counts the cache and thinking apart. */
export function addOpenCodeStepUsage(total: DriverTurnUsage | undefined, tokens: unknown, cost: unknown): DriverTurnUsage {
  const used = asRecord(tokens);
  const cache = asRecord(used?.['cache']);
  const fromCache = count(cache?.['read']);
  const toCache = count(cache?.['write']);
  const thinking = count(used?.['reasoning']);
  const costUsd = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
  return {
    inputTokens: (total?.inputTokens ?? 0) + count(used?.['input']) + fromCache + toCache,
    outputTokens: (total?.outputTokens ?? 0) + count(used?.['output']) + thinking,
    cacheReadTokens: (total?.cacheReadTokens ?? 0) + fromCache,
    cacheWriteTokens: (total?.cacheWriteTokens ?? 0) + toCache,
    thinkingTokens: (total?.thinkingTokens ?? 0) + thinking,
    ...(costUsd !== undefined || total?.costUsd !== undefined ? { costUsd: (total?.costUsd ?? 0) + (costUsd ?? 0) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Which OpenCode is running
// ---------------------------------------------------------------------------

/** OpenCode 1 or OpenCode 2, whose servers have different routes and events. */
export type OpenCodeGeneration = 'v1' | 'v2';

class OpenCodePortConflictError extends Error {
  constructor(baseClean: string) {
    super(`Port conflict: another program answers at ${baseClean}, where OpenCode was started. OpenCode's password was not sent to it.`);
  }
}

/** Verify a genuine OpenCode `/global/health` HTTP 200 JSON response (never accepting 404 or unrelated HTML/text services). */
export async function isValidOpenCodeHealthResponse(resp: Response): Promise<boolean> {
  if (!resp.ok) {
    await discardBody(resp);
    return false;
  }
  try {
    const raw = await readBoundedJsonStrict(resp, MAX_SMALL_JSON_BYTES, 'OpenCode');
    const rec = asRecord(raw);
    if (!rec) return false;
    if ('healthy' in rec && rec['healthy'] !== true) return false;
    return rec['healthy'] === true || typeof rec['version'] === 'string' || rec['ok'] === true;
  } catch {
    return false;
  }
}

/** Whether `/api/info` was answered by an OpenCode that has the routes of OpenCode 2. */
async function isOpenCodeV2Info(response: Response): Promise<boolean> {
  if (!response.ok) {
    await discardBody(response);
    return false;
  }
  try {
    const body = asRecord(await readBoundedJsonStrict(response, MAX_SMALL_JSON_BYTES, 'OpenCode'));
    const version = text(body?.['version']) ?? text(asRecord(body?.['data'])?.['version']);
    return Number.parseInt(version ?? '', 10) >= 2;
  } catch {
    return false;
  }
}

/** A server GoodVibes has started, and how to ask it. */
interface StartedOpenCode extends OpenCodeServer {
  readonly authorization: string;
  readonly ended: AbortSignal;
}

/** Waits until a started server says which OpenCode it is, for as long as it runs. Undefined when it has ended. */
export async function whenOpenCodeAnswers(server: StartedOpenCode, signal: AbortSignal | undefined): Promise<OpenCodeGeneration | undefined> {
  const over = signal ? AbortSignal.any([signal, server.ended]) : server.ended;
  // A server that is just starting can take a request and never answer it.
  let answerMs = FIRST_READY_ANSWER_MS;
  while (!over.aborted) {
    const limit = AbortSignal.timeout(answerMs);
    try {
      const generation = await probeOpenCodeGeneration(server, AbortSignal.any([over, limit]));
      if (generation) return generation;
    } catch (err) {
      if (err instanceof OpenCodePortConflictError) throw err;
    }
    if (limit.aborted) answerMs = Math.min(ANSWER_LIMIT_MS, answerMs * 2);
    await doneOrAborted(pause(READY_CHECK_MS), over);
  }
  signal?.throwIfAborted();
  return undefined;
}

/**
 * Which OpenCode the server is; undefined while it is not ready. Our server refuses a request without its
 * password, so each address is asked without one first. What answers all the same is another program,
 * which must not see the password.
 */
async function probeOpenCodeGeneration(server: StartedOpenCode, signal: AbortSignal): Promise<OpenCodeGeneration | undefined> {
  const ask = (path: string, headers: Readonly<Record<string, string>>): Promise<Response> =>
    requestOpenCode({ ...server, headers }, 'GET', path, { signal });
  for (const [path, generation, isOurs] of [
    ['/global/health', 'v1', isValidOpenCodeHealthResponse],
    ['/api/info', 'v2', isOpenCodeV2Info],
  ] as const) {
    const open = await ask(path, server.headers);
    if (open.ok && await isJson(open)) throw new OpenCodePortConflictError(server.baseClean);
    await discardBody(open);
    if (open.status !== 401) continue;
    if (await isOurs(await ask(path, { ...server.headers, authorization: server.authorization }))) return generation;
  }
  return undefined;
}

/** Not for an empty answer: OpenCode 2 has a page at any address, which can come without its content while it starts. */
async function isJson(response: Response): Promise<boolean> {
  try {
    JSON.parse(await readBoundedTextStrict(response, MAX_SMALL_JSON_BYTES, 'The answer of OpenCode'));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Answers to OpenCode's requests
// ---------------------------------------------------------------------------

/**
 * Sends an answer; what comes back is why OpenCode did not take it. A request it no longer has is settled.
 * While OpenCode cannot be reached the answer is sent again, until `isOver`.
 */
export async function sendOpenCodeReply(
  fetchImpl: OpenCodeControlFetchLike,
  url: string,
  method: string,
  headers: Readonly<Record<string, string>>,
  body: unknown,
  isOver: () => boolean,
): Promise<string | undefined> {
  for (;;) {
    try {
      const response = await fetchImpl(url, {
        method,
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      if (response.ok || response.status === 404 || response.status === 409) {
        await discardBody(response);
        return undefined;
      }
      return await refusalOf(response);
    } catch (err) {
      if (isOver()) return firstChars(err instanceof Error ? err.message : String(err), MAX_REASON_CHARS);
    }
    await pause(REPLY_AGAIN_MS);
  }
}

/**
 * Gets an answer and sends it. The user is asked again when OpenCode did not take it. When that does not
 * help, or no user was asked, the turn is given up: OpenCode would wait for this answer for good.
 */
export async function answerOpenCodeRequest<A>(request: {
  readonly ask: (reason: string | undefined) => Promise<A>;
  readonly reply: (answer: A) => Promise<string | undefined>;
  readonly fromCard: (answer: A) => boolean;
  readonly over: () => boolean;
  readonly abandon: (error: Error) => void;
}): Promise<void> {
  try {
    let refusal: string | undefined;
    for (let repeats = 0; repeats <= MAX_CARD_REPEATS; repeats += 1) {
      const answer = await request.ask(refusal);
      refusal = await request.reply(answer);
      if (refusal === undefined || request.over()) return;
      if (!request.fromCard(answer)) break;
    }
    request.abandon(new Error(`OpenCode did not take the answer to its request (${refusal ?? 'no reason given'}), so it could not go on.`));
  } catch (err) {
    if (!request.over()) request.abandon(err instanceof Error ? err : new Error(String(err)));
  }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export interface OpenCodeFile {
  readonly mime: string;
  readonly filename: string;
  readonly url: string;
}

/** The attachments OpenCode hands on to the model itself; the message names the others by their path. */
export function openCodeFiles(attachments: readonly AttachmentRecord[] | undefined): readonly OpenCodeFile[] {
  const images = attachedImages(attachments).map((image) => ({
    mime: image.mimeType,
    filename: image.name,
    url: image.path ? pathToFileURL(image.path).href : `data:${image.mimeType};base64,${image.dataBase64}`,
  }));
  const documents = (attachments ?? []).flatMap(({ name, mimeType, path, storedAs, dataBase64 }) => {
    const mime = mimeType.split(';', 1)[0]!.trim().toLowerCase();
    // OpenCode puts the whole file into its request, so one that is too large for that only has its path in the message.
    const isTooLarge = storedAs !== undefined && dataBase64 === undefined;
    return path && !isTooLarge && (mime === 'text/plain' || mime === 'application/pdf')
      ? [{ mime, filename: name, url: pathToFileURL(path).href }]
      : [];
  });
  return [...images, ...documents];
}

/** A message for OpenCode 1: the text first, then its files. `sessionId` is GoodVibes' own. */
export function openCodeParts(
  message: string,
  attachments: readonly AttachmentRecord[] | undefined,
  sessionId: string,
): ReadonlyArray<Readonly<Record<string, unknown>>> {
  return [
    { type: 'text', text: message, metadata: markOf(sessionId) },
    ...openCodeFiles(attachments).map((file) => ({ type: 'file', ...file })),
  ];
}

/** Adds a message to the running turn of OpenCode 1, which reads it before its next step. */
export async function steerOpenCodeSessionHttp(server: OpenCodeServer, input: {
  /** GoodVibes' own. */
  readonly sessionId: string;
  readonly encodedRemoteSessionId: string;
  readonly prompt: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** What the running turn was sent with. Every step takes this from the newest message. */
  readonly turn: Readonly<Record<string, unknown>>;
}): Promise<void> {
  const message = input.prompt.trim();
  if (!message) throw new Error('Write something before you send it.');
  const response = await requestOpenCode(server, 'POST', `/session/${input.encodedRemoteSessionId}/prompt_async`, {
    body: { ...input.turn, parts: openCodeParts(message, input.attachments, input.sessionId) },
  });
  if (response.ok) return discardBody(response);
  if (response.status === 404 || response.status === 405 || response.status === 501) {
    await discardBody(response);
    throw new SteerNotPossibleError(`This OpenCode server takes no message while it replies (HTTP ${response.status}).`);
  }
  throw new Error(`OpenCode did not take the message (${await refusalOf(response)}).`);
}

/**
 * What a call was given that OpenCode 1 asks about; `asked` is what the question says of the call. The question
 * goes out a moment before the message has the input, so it is read from there and not from the events so far.
 */
export async function readOpenCodeCallInput(
  server: OpenCodeServer,
  sessionId: string,
  asked: unknown,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  const { messageID, callID } = asRecord(asked) ?? {};
  if (typeof messageID !== 'string' || typeof callID !== 'string') return undefined;
  try {
    const path = `/session/${encodeSafePathSegment(sessionId, 'sessionId')}/message/${encodeSafePathSegment(messageID, 'messageID')}`;
    const response = await requestOpenCode(server, 'GET', path, { signal: withAnswerLimit(signal) });
    if (!response.ok) {
      await discardBody(response);
      return undefined;
    }
    const parts = asRecord(await readBoundedJsonStrict(response, LONGEST_TEXT, 'OpenCode'))?.['parts'];
    const call = Array.isArray(parts) ? parts.map(asRecord).find((part) => part?.['callID'] === callID) : undefined;
    const input = asRecord(asRecord(call?.['state'])?.['input']);
    return input && Object.keys(input).length > 0 ? input : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// The server's address and what it streams
// ---------------------------------------------------------------------------

/** Allocate a free ephemeral TCP port on `127.0.0.1` via `net.createServer().listen(0, '127.0.0.1')`. */
export async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.once('error', (err) => rejectPort(err));
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        rejectPort(new Error('Failed to allocate ephemeral loopback port'));
        return;
      }
      const port = addr.port;
      srv.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

/** Strictly enforce loopback origin (`http://127.0.0.1` / `http://localhost` / `http://[::1]`) for OpenCode HTTP servers. */
export function assertLoopbackBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`OpenCode baseUrl must use http:// or https:// (got ${parsed.protocol})`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
    throw new Error(`OpenCode HTTP server must bind to loopback only (refused host "${parsed.hostname}")`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('OpenCode baseUrl must not embed credentials');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error('OpenCode baseUrl must not include query string or fragment');
  }
  return parsed.toString().replace(/\/$/, '');
}

export interface OpenCodeSseStreamState {
  sawExplicitDelta: boolean;
  readonly seenPartText: Map<string, string>;
  readonly seenPartLen?: Map<string, number> | undefined;
  /** Set once the stream was not open for a while. */
  gap?: OpenCodeGap;
  /** The part that the text shown so far ends with. */
  lastText?: string;
}

/** The texts and thoughts, by their parts, for which there is no doubt how much of them has been told since a gap. */
export interface OpenCodeGap {
  /** Those that began on the stream that is open now. */
  readonly begun: Set<string>;
  readonly finished: Set<string>;
}

/**
 * Compute any incremental delta from a cumulative `message.part.updated` text frame
 * while capping stored prefix strings in `seenPartText` at `MAX_SEEN_PART_PREFIX_BYTES`
 * and tracking true lengths in `seenPartLen`.
 */
export function updateOpenCodePartTextState(
  state: OpenCodeSseStreamState,
  seenPartLen: Map<string, number>,
  partId: string,
  nextText: string,
  hasExplicitDelta: boolean,
): string {
  const prevPrefix = state.seenPartText.get(partId) ?? '';
  const prevLen = seenPartLen.get(partId) ?? prevPrefix.length;
  let delta = '';
  if (!hasExplicitDelta && !state.sawExplicitDelta && nextText.startsWith(prevPrefix) && nextText.length > prevLen) {
    delta = nextText.slice(prevLen);
  }
  if (state.seenPartText.size >= MAX_SEEN_PART_TEXT_ENTRIES && !state.seenPartText.has(partId)) {
    const oldest = state.seenPartText.keys().next().value;
    if (oldest !== undefined) {
      state.seenPartText.delete(oldest);
      seenPartLen.delete(oldest);
    }
  }
  state.seenPartText.set(
    partId,
    nextText.length <= MAX_SEEN_PART_PREFIX_BYTES ? nextText : nextText.slice(0, MAX_SEEN_PART_PREFIX_BYTES),
  );
  seenPartLen.set(partId, nextText.length);
  return delta;
}

function clampPct(raw: number): number {
  return Math.max(0, Math.min(100, Math.round(raw)));
}

function parseFiniteNonNeg(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Extract rate-limit windows from OpenCode HTTP response headers (if any). */
export function extractOpenCodeRateLimitHeaders(
  headers: Headers,
  status?: number,
): DriverUsageLimits | undefined {
  const windows: DriverUsageWindow[] = [];
  const reqLimit = parseFiniteNonNeg(headers.get('x-ratelimit-limit-requests') ?? headers.get('x-ratelimit-limit'));
  const reqRem = parseFiniteNonNeg(headers.get('x-ratelimit-remaining-requests') ?? headers.get('x-ratelimit-remaining'));
  const reqReset = headers.get('x-ratelimit-reset-requests') ?? headers.get('x-ratelimit-reset') ?? undefined;
  if (reqLimit !== undefined && reqLimit > 0 && reqRem !== undefined) {
    windows.push({
      label: 'Requests',
      usedPct: clampPct(((reqLimit - reqRem) / reqLimit) * 100),
      ...(reqReset ? { resetsAt: reqReset.trim() } : {}),
    });
  }
  const tokLimit = parseFiniteNonNeg(headers.get('x-ratelimit-limit-tokens'));
  const tokRem = parseFiniteNonNeg(headers.get('x-ratelimit-remaining-tokens'));
  const tokReset = headers.get('x-ratelimit-reset-tokens') ?? undefined;
  if (tokLimit !== undefined && tokLimit > 0 && tokRem !== undefined) {
    windows.push({
      label: 'Tokens',
      usedPct: clampPct(((tokLimit - tokRem) / tokLimit) * 100),
      ...(tokReset ? { resetsAt: tokReset.trim() } : {}),
    });
  }
  if (windows.length === 0 && status === 429) {
    const retryAfter = headers.get('retry-after')?.trim();
    windows.push({
      label: 'Rate limit',
      usedPct: 100,
      ...(retryAfter ? { resetsAt: retryAfter } : {}),
    });
  }
  if (windows.length === 0) return undefined;
  return {
    driverId: 'opencode',
    available: true,
    partial: true,
    summary: windows.map((w) => `${w.label}: ${w.usedPct}%`).join(' · '),
    windows,
  };
}
