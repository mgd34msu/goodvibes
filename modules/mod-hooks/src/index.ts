import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineModule,
  firstChars,
  HOOK_ANSWER_TOO_LONG,
  hookContext,
  HookStoppedError,
  hookText,
  MAX_HOOK_ANSWER_BYTES,
  MAX_HOOK_VARIABLE_BYTES,
  pastHookRunText,
  type GoodVibesModule,
  type HookRunWatcher,
  unrefTimer,
} from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { changeLeftOut, type RuleWarning } from '@goodvibes/policy';
import { MOD_HOOKS_MIGRATIONS } from './migrations.ts';
import { parseJsonExactly, redactKnownValues } from '@goodvibes/redaction';
import {
  afterAskingGit,
  assertSafePublicHttpUrl,
  assertSafeServiceBaseUrl,
  assertSafeWorkspaceDir,
  BlockedAddressError,
  buildSanitizedEnv,
  NoAnswerError,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination, resolveShellCommandArgv,
  spawnContainedProcess,
  stopChildGracefully,
  TooLargeError,
  untilSandboxIsKnown,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { hookContractSearchBattery } from './batteries.ts';

export * from './batteries.ts';

export type HookStage =
  | 'pre-tool'
  | 'post-tool'
  | 'pre-turn'
  | 'post-turn'
  | 'pre-session'
  | 'post-session'
  | 'pre-compact'
  | 'post-compact'
  | 'on-error';
export type HookAction = 'allow' | 'deny' | 'warn' | 'ask';
export type HookRunnerKind = 'pattern' | 'command' | 'http' | 'prompt';

/** The longest a timer can wait, more than 24 days. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const SWITCHED_OFF = 'The hooks were switched off meanwhile, or GoodVibes stopped.';
const STOPPED_BEFORE = 'The reply was stopped, or the hooks were switched off, before this hook began.';
const STOPPED = 'The hook was stopped before it had answered.';
const REMOVED = 'The hook was removed while it ran.';
const NOT_ASKED = 'The decision model could not be asked.';
const NOT_SURE = 'The decision model was not sure, so the hook counts.';

const timeoutMsOf = (seconds: number): number => Math.min(MAX_TIMER_MS, Math.ceil(seconds * 1_000));

const tookTooLong = (seconds: number | undefined): string =>
  (seconds === undefined ? 'The hook took too long to answer.' : `The hook did not answer within ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`);

const unreadable = (why: string): string => `The hook gave an answer that can't be read: ${why}`;

/** Why the address of a hook was no use. What stands alone stays as it is, as when `signal` ended the hook. */
function whyNoUse(err: unknown, url: string, what: string, signal?: AbortSignal): string {
  const said = err instanceof Error ? err.message : String(err);
  if (signal?.aborted || err instanceof TooLargeError) return said;
  // These name no more than the server. With `hook` in the address, hiding its parts would leave holes in them.
  const isOwn = err instanceof NoAnswerError || err instanceof BlockedAddressError;
  return `${what}: ${firstChars(isOwn ? said : scrubHookErrorMessage(said, url), 300)}`;
}

const HOOK_STAGE_SCHEMA = z.enum([
  'pre-tool',
  'post-tool',
  'pre-turn',
  'post-turn',
  'pre-session',
  'post-session',
  'pre-compact',
  'post-compact',
  'on-error',
]);

const HOOK_TIMEOUT_SCHEMA = z.number().positive().finite().describe('Seconds after which the hook is ended. Without it, it runs to its end.');

/**
 * Mask path segments and query-string parameter values (and strip userinfo/fragment) from HTTP
 * hook URLs before persisting or returning them in `hooks.register` / `hooks.list` views while
 * preserving the raw URL internally (or in `secretStore`) for outbound `dispatchAsync` requests.
 */
export function maskHookUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    u.hash = '';
    const maskedPath = u.pathname && u.pathname !== '/' ? '/REDACTED' : u.pathname;
    const rawSearch = u.search;
    if (rawSearch.length > 1) {
      const maskedParts = rawSearch.slice(1).split('&').map((part) => {
        const eqIdx = part.indexOf('=');
        if (eqIdx === -1) return 'REDACTED';
        const key = part.slice(0, eqIdx);
        return key ? `${key}=REDACTED` : 'REDACTED';
      });
      return `${u.origin}${maskedPath}?${maskedParts.join('&')}`;
    }
    return `${u.origin}${maskedPath}`;
  } catch {
    return '[INVALID_URL]';
  }
}

function scrubHookErrorMessage(rawMessage: string, hookUrl: string): string {
  const urlSecrets: string[] = [];
  const trimmedUrl = hookUrl.trim();
  if (trimmedUrl.length >= 4) urlSecrets.push(trimmedUrl);
  try {
    const parsed = new URL(trimmedUrl);
    for (const seg of parsed.pathname.split('/')) {
      if (seg.length >= 4) urlSecrets.push(seg);
      try {
        const decoded = decodeURIComponent(seg);
        if (decoded.length >= 4 && decoded !== seg) urlSecrets.push(decoded);
      } catch {
        // Ignore malformed percent-encoding
      }
    }
    for (const [, val] of parsed.searchParams) {
      if (val.length >= 4) urlSecrets.push(val);
    }
    if (parsed.search.length > 1) {
      for (const part of parsed.search.slice(1).split('&')) {
        const eqIdx = part.indexOf('=');
        const rawVal = eqIdx === -1 ? part : part.slice(eqIdx + 1);
        if (rawVal.length >= 4) urlSecrets.push(rawVal);
      }
    }
    if (parsed.password && parsed.password.length >= 4) urlSecrets.push(parsed.password);
  } catch {
    // Best-effort path & query secret extraction
  }
  const maskedUrls = rawMessage.replace(/https?:\/\/[^\s"'<>)\]}]+/gi, (match) => {
    const trailing = match.match(/[.,;:!?]+$/)?.[0] ?? '';
    const candidate = trailing ? match.slice(0, -trailing.length) : match;
    return `${maskHookUrl(candidate)}${trailing}`;
  });
  return redactKnownValues(maskedUrls, urlSecrets);
}

export interface HookRule {
  readonly id: string;
  readonly name: string;
  readonly stage: HookStage;
  /** Supports exact tool name, wildcard glob (`git_*`), `Phase:Category:Specific` event paths, or `effect:<riskClass>`. */
  readonly toolPattern: string;
  readonly action: HookAction;
  readonly message: string;
  readonly priority: number;
  readonly runner?: HookRunnerKind | undefined;
  readonly command?: string | undefined;
  readonly url?: string | undefined;
  /** Fire-and-forget background execution — strictly allowed ONLY on post-* stages. */
  readonly asyncBackground?: boolean | undefined;
  /** Opt-in to allow loopback/LAN HTTP hook destinations (default false: public destinations only; cloud metadata always blocked). */
  readonly allowInternal?: boolean | undefined;
  /** The seconds after which it is ended. Without them it runs to its end. */
  readonly timeout?: number | undefined;
}

export interface HookDispatchResult {
  readonly allowed: boolean;
  readonly decision?: 'allow' | 'deny' | 'ask' | undefined;
  readonly warnings: readonly string[];
  readonly matchedAllowBy?: string | undefined;
  readonly deniedBy?: string | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Record<string, unknown> | undefined;
  readonly additionalContext?: readonly string[] | undefined;
}

export interface HookTraceRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly stage: HookStage;
  readonly target: string;
  readonly decision: string;
  readonly durationMs: number;
  readonly detail?: string | undefined;
  readonly createdAt: number;
}

const MAX_HOOK_TRACES = 500;

/**
 * Linear-time two-pointer wildcard glob matcher (`*` matches 0+ chars) — guaranteed O(N*M) worst case,
 * completely immune to regex catastrophic backtracking ReDoS.
 */
function matchGlob(pattern: string, target: string): boolean {
  if (pattern === '*') return true;
  if (!pattern.includes('*')) return pattern === target;
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < target.length) {
    if (pi < pattern.length && pattern[pi] === target[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi += 1;
  return pi === pattern.length;
}

/**
 * Match a hook pattern against tool name, optional `effect:<class>` matcher, or `Phase:Category:Specific` event path.
 */
export function matchesHookPattern(
  pattern: string,
  target: string,
  meta?: { readonly effectClass?: string | undefined; readonly eventPath?: string | undefined },
): boolean {
  const p = pattern.trim();
  if (p.toLowerCase().startsWith('effect:')) {
    const want = p.slice('effect:'.length).trim().toLowerCase();
    return Boolean(meta?.effectClass && matchGlob(want, meta.effectClass.toLowerCase()));
  }
  if (p.includes(':') && meta?.eventPath) {
    if (matchGlob(p.toLowerCase(), meta.eventPath.toLowerCase())) {
      return true;
    }
  }
  return matchGlob(p, target);
}

type RichHookPayloadValue = {
  readonly decision?: HookAction | undefined;
  readonly allow?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly updatedInput?: Record<string, unknown> | undefined;
  readonly additionalContext?: string | undefined;
};

type RichHookJsonParseResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly value: RichHookPayloadValue }
  | { readonly kind: 'malformed'; readonly reason: string };

function validateRichHookPayload(parsedUnknown: unknown): Exclude<RichHookJsonParseResult, { readonly kind: 'none' }> {
  if (parsedUnknown === null || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    return { kind: 'malformed', reason: unreadable('it is not a JSON object.') };
  }
  const parsed = parsedUnknown as Record<string, unknown>;
  const dec = parsed['decision'];
  const decision = dec === 'allow' || dec === 'deny' || dec === 'ask' || dec === 'warn' ? dec : undefined;
  if (dec !== undefined && !decision) {
    return { kind: 'malformed', reason: unreadable('its "decision" is none of "allow", "deny", "ask" and "warn".') };
  }
  const allowRaw = parsed['allow'];
  if (allowRaw !== undefined && typeof allowRaw !== 'boolean') {
    return { kind: 'malformed', reason: unreadable('its "allow" is neither true nor false.') };
  }
  const allow = typeof allowRaw === 'boolean' ? allowRaw : undefined;
  const reason = typeof parsed['reason'] === 'string' ? parsed['reason'].trim() : undefined;
  const updatedInput = parsed['updatedInput'] && typeof parsed['updatedInput'] === 'object' && !Array.isArray(parsed['updatedInput'])
    ? (parsed['updatedInput'] as Record<string, unknown>)
    : undefined;
  const additionalContext = typeof parsed['additionalContext'] === 'string' ? parsed['additionalContext'] : undefined;
  return {
    kind: 'ok',
    value: {
      ...(decision ? { decision } : {}),
      ...(allow !== undefined ? { allow } : {}),
      ...(reason ? { reason } : {}),
      ...(updatedInput ? { updatedInput } : {}),
      ...(additionalContext ? { additionalContext } : {}),
    },
  };
}

function parseRichHookJson(raw: string): RichHookJsonParseResult {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed.startsWith('{')) return { kind: 'none' };
  let parsedUnknown: unknown;
  try {
    parsedUnknown = parseJsonExactly(trimmed);
  } catch {
    return { kind: 'malformed', reason: unreadable('its JSON is not valid.') };
  }
  return validateRichHookPayload(parsedUnknown);
}

function extractMediaType(contentTypeHeader: string | null): string {
  return (contentTypeHeader ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function isJsonHookMediaType(mediaType: string): boolean {
  if (mediaType === '' || mediaType === 'application/json' || mediaType === 'text/json') {
    return true;
  }
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+\+json$/.test(mediaType);
}

async function readHookStreamBounded(
  stream: ReadableStream<Uint8Array> | undefined,
  maxBytes: number,
  killSignal: AbortSignal,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (!stream) return { text: '', truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  const onKill = (): void => {
    void reader.cancel().catch(() => {});
  };
  killSignal.addEventListener('abort', onKill, { once: true });
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength <= maxBytes) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        truncated = true;
        const rem = maxBytes - total;
        if (rem > 0) {
          chunks.push(value.subarray(0, rem));
          total += rem;
        }
      }
    }
  } catch {
    // Stream cancelled during forced termination
  } finally {
    killSignal.removeEventListener('abort', onKill);
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated };
}

export interface HookCommandRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted?: boolean | undefined;
  readonly stdoutTruncated?: boolean | undefined;
  readonly stderrTruncated?: boolean | undefined;
}

export type HookCommandRunnerFn = (
  command: string,
  stdinPayload: string,
  options: {
    readonly cwd: string;
    readonly env: Record<string, string | undefined>;
    /** Without it, the command runs to its end. */
    readonly timeoutMs?: number | undefined;
    readonly maxOutputBytes: number;
    readonly boundary?: 'host-allowed' | 'required' | undefined;
    readonly sessionFolder?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
) => Promise<HookCommandRunResult>;

const runHookCommandWithStdin: HookCommandRunnerFn = async (command, stdinPayload, options) => {
  await untilSandboxIsKnown();
  const sanitizedEnv = buildSanitizedEnv(process.env, options.env);
  const proc = await afterAskingGit(() => (options.signal?.aborted ? undefined : spawnContainedProcess(resolveShellCommandArgv(command), {
    cwd: options.cwd,
    env: sanitizedEnv,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    hasOutputsByName: true,
    sandboxPolicy: 'contain',
    boundary: options.boundary ?? 'host-allowed',
    sessionFolder: options.sessionFolder,
  })), options.signal);
  if (!proc) {
    return {
      exitCode: -1,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }
  const giveInput = async (): Promise<void> => {
    await proc.stdin?.write(stdinPayload);
    await proc.stdin?.end?.();
  };
  void giveInput().catch(() => { /* It has ended without reading all of it. */ });

  let timedOut = false;
  let aborted = false;
  let terminating = false;
  const readerKill = new AbortController();
  const terminateChild = (): void => {
    if (terminating) return;
    terminating = true;
    void stopChildGracefully(proc, { graceMs: 250, forcedExitMs: 1_500 }).finally(() => {
      readerKill.abort();
    });
  };
  const onAbort = (): void => {
    aborted = true;
    terminateChild();
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  const timer = options.timeoutMs === undefined
    ? undefined
    : setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, options.timeoutMs);
  if (timer) unrefTimer(timer);

  try {
    const [stdoutRes, stderrRes, exitCode] = await Promise.all([
      readHookStreamBounded(proc.stdout, options.maxOutputBytes, readerKill.signal),
      readHookStreamBounded(proc.stderr, options.maxOutputBytes, readerKill.signal),
      proc.exited,
    ]);
    return {
      exitCode,
      stdout: stdoutRes.text,
      stderr: stderrRes.text,
      timedOut,
      ...(aborted ? { aborted: true } : {}),
      stdoutTruncated: stdoutRes.truncated,
      stderrTruncated: stderrRes.truncated,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
};

export interface HookSecretStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): boolean | void;
}

/** Says why a command is never run. `stop` ends a check that takes long, and then the command isn't run. */
type NeverRunCheck = (command: string, workspaceRoot?: string, stop?: AbortSignal) => string | undefined | Promise<string | undefined>;

export class HookChainEngine {
  private readonly rules = new Map<string, HookRule>();
  private readonly db?: Database | undefined;
  private readonly isNeverRun?: NeverRunCheck | undefined;
  private readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  private readonly secretStore?: HookSecretStore | undefined;
  private readonly requireOsContainment?: (() => boolean) | undefined;
  private readonly commandFolder?: ((sessionId?: string) => string | undefined) | undefined;
  private readonly onWarning?: ((sessionId: string, warning: RuleWarning) => void) | undefined;
  private readonly onRun?: HookRunWatcher | undefined;
  private readonly memoryTraces: HookTraceRecord[] = [];
  private readonly disposeController = new AbortController();
  /** Called when a hook comes, changes or goes. */
  onListChanged: (() => void) | undefined;

  constructor(
    db?: Database,
    options?: {
      readonly isNeverRun?: NeverRunCheck | undefined;
      readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
      readonly secretStore?: HookSecretStore | undefined;
      readonly requireOsContainment?: (() => boolean) | undefined;
      /** What a session's commands have as `/tmp`, see `sessionFolder`. */
      readonly commandFolder?: ((sessionId?: string) => string | undefined) | undefined;
      /** Tells the user what a hook warns of in a session. */
      readonly onWarning?: ((sessionId: string, warning: RuleWarning) => void) | undefined;
      /** Shows the user what runs. */
      readonly onRun?: HookRunWatcher | undefined;
    },
  ) {
    this.db = db;
    this.onWarning = options?.onWarning;
    this.onRun = options?.onRun;
    this.isNeverRun = options?.isNeverRun;
    this.judgmentPort = options?.judgmentPort;
    this.secretStore = options?.secretStore;
    this.requireOsContainment = options?.requireOsContainment;
    this.commandFolder = options?.commandFolder;
    if (db) {
      runSchemaMigrations(db, 'mod-hooks', MOD_HOOKS_MIGRATIONS, {
        allowBaselineChecksumAdoption: true,
      });
      this.loadFromDb();
    }
  }

  private loadFromDb(): void {
    if (!this.db) return;
    const rows = this.db.query<
      {
        id: string; name: string; stage: string; tool_pattern: string; action: string; message: string;
        priority: number; runner: string | null; command: string | null; url: string | null;
        async_background: number | null; allow_internal: number | null; timeout_seconds: number | null;
      },
      []
    >('SELECT id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background, allow_internal, timeout_seconds FROM mod_hooks ORDER BY priority ASC').all();
    for (const r of rows) {
      if (this.rules.has(r.id)) continue;
      this.rules.set(r.id, {
        id: r.id,
        name: r.name,
        stage: r.stage as HookStage,
        toolPattern: r.tool_pattern,
        action: r.action as HookAction,
        message: r.message,
        priority: r.priority,
        ...(r.runner ? { runner: r.runner as HookRunnerKind } : {}),
        ...(r.command ? { command: r.command } : {}),
        ...(r.url ? { url: r.url } : {}),
        ...(r.async_background === 1 ? { asyncBackground: true } : {}),
        ...(r.allow_internal === 1 ? { allowInternal: true } : {}),
        ...(r.timeout_seconds !== null ? { timeout: r.timeout_seconds } : {}),
      });
    }
  }

  private recordTrace(entry: Omit<HookTraceRecord, 'id' | 'createdAt'>): void {
    const rec: HookTraceRecord = {
      id: `htr_${randomUUID().slice(0, 10)}`,
      ...entry,
      ...(entry.detail ? { detail: firstChars(entry.detail, 300) } : {}),
      createdAt: Date.now(),
    };
    if (this.db) {
      this.db.query(
        'INSERT INTO mod_hook_traces (id, rule_id, rule_name, stage, target, decision, duration_ms, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(rec.id, rec.ruleId, rec.ruleName, rec.stage, rec.target, rec.decision, rec.durationMs, rec.detail ?? null, rec.createdAt);
      this.db.query(
        'DELETE FROM mod_hook_traces WHERE id NOT IN (SELECT id FROM mod_hook_traces ORDER BY created_at DESC, rowid DESC LIMIT ?)',
      ).run(MAX_HOOK_TRACES);
    } else {
      this.memoryTraces.unshift(rec);
      if (this.memoryTraces.length > MAX_HOOK_TRACES) this.memoryTraces.length = MAX_HOOK_TRACES;
    }
  }

  listTraces(limit = 50): HookTraceRecord[] {
    const clamped = Math.max(1, Math.min(MAX_HOOK_TRACES, limit));
    if (!this.db) return this.memoryTraces.slice(0, clamped);
    return this.db.query<
      { id: string; rule_id: string; rule_name: string; stage: string; target: string; decision: string; duration_ms: number; detail: string | null; created_at: number },
      [number]
    >('SELECT * FROM mod_hook_traces ORDER BY created_at DESC, rowid DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      ruleId: r.rule_id,
      ruleName: r.rule_name,
      stage: r.stage as HookStage,
      target: r.target,
      decision: r.decision,
      durationMs: r.duration_ms,
      ...(r.detail ? { detail: r.detail } : {}),
      createdAt: r.created_at,
    }));
  }

  register(input: {
    readonly name: string;
    readonly stage: HookStage;
    readonly toolPattern: string;
    readonly action: HookAction;
    readonly message: string;
    readonly priority?: number | undefined;
    readonly runner?: HookRunnerKind | undefined;
    readonly command?: string | undefined;
    readonly url?: string | undefined;
    readonly asyncBackground?: boolean | undefined;
    readonly allowInternal?: boolean | undefined;
    readonly timeout?: number | undefined;
  }): HookRule {
    if (input.asyncBackground && input.stage.startsWith('pre-')) {
      throw new Error(`Background async hooks are forbidden on blocking stage "${input.stage}" (only allowed on post-* / on-error stages).`);
    }
    const id = `hook_${randomUUID().slice(0, 10)}`;
    const trimmedName = input.name.trim();
    const trimmedCommand = input.command?.trim();
    const trimmedUrl = input.url?.trim();
    const allowInternal = input.allowInternal === true;
    const validatedUrl = trimmedUrl
      ? allowInternal
        ? assertSafeServiceBaseUrl(trimmedUrl, `the address of the hook "${trimmedName}"`, { allowQuery: true })
        : (() => {
            const parsed = assertSafePublicHttpUrl(trimmedUrl);
            return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
          })()
      : undefined;
    const runner = input.runner ?? (trimmedCommand ? 'command' : validatedUrl ? 'http' : 'pattern');
    if (runner === 'command' && !trimmedCommand) {
      throw new Error(`Hook "${trimmedName}" with runner "command" requires a non-empty command.`);
    }
    if (runner === 'http' && !validatedUrl) {
      throw new Error(`Hook "${trimmedName}" with runner "http" requires a valid url.`);
    }
    const persistedUrl = validatedUrl && this.secretStore ? maskHookUrl(validatedUrl) : validatedUrl;
    const rule: HookRule = {
      id,
      name: trimmedName,
      stage: input.stage,
      toolPattern: input.toolPattern.trim(),
      action: input.action,
      message: input.message.trim(),
      priority: input.priority ?? 100,
      runner,
      ...(trimmedCommand ? { command: trimmedCommand } : {}),
      ...(persistedUrl ? { url: persistedUrl } : {}),
      ...(input.asyncBackground ? { asyncBackground: true } : {}),
      ...(allowInternal ? { allowInternal: true } : {}),
      ...(input.timeout !== undefined ? { timeout: input.timeout } : {}),
    };
    let storedSecret = false;
    if (validatedUrl && this.secretStore) {
      this.secretStore.set(`hooks.url.${rule.id}`, validatedUrl);
      storedSecret = true;
    }
    try {
      this.db?.query(
        'INSERT OR REPLACE INTO mod_hooks (id, name, stage, tool_pattern, action, message, priority, runner, command, url, async_background, allow_internal, timeout_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(rule.id, rule.name, rule.stage, rule.toolPattern, rule.action, rule.message, rule.priority, rule.runner ?? null, rule.command ?? null, rule.url ?? null, rule.asyncBackground ? 1 : 0, rule.allowInternal ? 1 : 0, rule.timeout ?? null);
    } catch (err) {
      if (storedSecret) {
        try {
          this.secretStore?.delete(`hooks.url.${rule.id}`);
        } catch {
          // Best-effort vault rollback on DB write failure
        }
      }
      throw err;
    }
    this.rules.set(id, rule);
    this.onListChanged?.();
    return this.toPublicRule(rule);
  }

  /** Sets the seconds after which a hook is ended, from its next run on. With `null` it runs to its end. */
  changeTimeout(id: string, timeout: number | null): HookRule {
    this.loadFromDb();
    const known = this.rules.get(id);
    if (!known) throw new Error('This hook was removed.');
    const { timeout: _before, ...rest } = known;
    const rule: HookRule = timeout === null ? rest : { ...rest, timeout };
    this.db?.query('UPDATE mod_hooks SET timeout_seconds = ? WHERE id = ?').run(timeout, id);
    this.rules.set(id, rule);
    this.onListChanged?.();
    return this.toPublicRule(rule);
  }

  private toPublicRule(rule: HookRule): HookRule {
    if (rule.url === undefined) return rule;
    return { ...rule, url: maskHookUrl(rule.url) };
  }

  private listInternal(): HookRule[] {
    this.loadFromDb();
    return [...this.rules.values()].sort((a, b) => a.priority - b.priority);
  }

  /** Whether a rule has something to say at this stage, or may have, depending on what it is about. */
  hasRules(stage: HookStage, toolName: string, eventPath?: string): boolean {
    return this.listInternal().some((rule) => rule.stage === stage && matchesHookPattern(rule.toolPattern, toolName, { eventPath }));
  }

  list(): HookRule[] {
    return this.listInternal().map((r) => this.toPublicRule(r));
  }

  remove(id: string): boolean {
    const removedMem = this.rules.delete(id);
    const removedDb = this.db ? this.db.query('DELETE FROM mod_hooks WHERE id = ?').run(id).changes > 0 : false;
    if (removedMem || removedDb) {
      this.secretStore?.delete(`hooks.url.${id}`);
      this.onListChanged?.();
    }
    return removedMem || removedDb;
  }

  clear(): void {
    this.loadFromDb();
    for (const id of this.rules.keys()) {
      this.secretStore?.delete(`hooks.url.${id}`);
    }
    this.rules.clear();
    this.db?.exec('DELETE FROM mod_hooks');
    this.onListChanged?.();
  }

  dispose(): void {
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort(new Error(SWITCHED_OFF));
    }
  }

  /**
   * A hook that does something of its own begins. Its signal aborts when the user stops it, when the reply it belongs to
   * is stopped, and with `timeoutMessage` when it reaches its own bound. A command keeps to that one by itself.
   */
  private beginRun(
    { name, timeout, asyncBackground }: HookRule,
    { stage, target, sessionId, signal: callerSignal }: {
      readonly stage: HookStage;
      readonly target: string;
      readonly sessionId?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
    timeoutMessage?: string,
  ): { readonly signal: AbortSignal; readonly cleanup: () => void } {
    const controller = new AbortController();
    const timer = timeoutMessage === undefined || timeout === undefined
      ? undefined
      : setTimeout(() => controller.abort(new DOMException(timeoutMessage, 'TimeoutError')), timeoutMsOf(timeout));
    if (timer) unrefTimer(timer);
    const ended = this.onRun?.({
      name, stage, target, sessionId, isBackground: asyncBackground && !stage.startsWith('pre-'), stop: () => controller.abort(new HookStoppedError()),
    });
    const onDispose = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(this.disposeController.signal.reason ?? new Error(SWITCHED_OFF));
      }
    };
    const onCallerAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(callerSignal?.reason ?? new Error(STOPPED));
      }
    };
    if (this.disposeController.signal.aborted) {
      onDispose();
    } else {
      this.disposeController.signal.addEventListener('abort', onDispose, { once: true });
    }
    if (callerSignal) {
      if (callerSignal.aborted) {
        onCallerAbort();
      } else {
        callerSignal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }
    return {
      signal: controller.signal,
      cleanup: () => {
        clearTimeout(timer);
        this.disposeController.signal.removeEventListener('abort', onDispose);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        ended?.(controller.signal.aborted);
      },
    };
  }

  dispatch(
    stage: HookStage,
    toolName: string,
    meta?: { readonly effectClass?: string | undefined; readonly eventPath?: string | undefined },
  ): HookDispatchResult {
    const warnings: string[] = [];
    let pendingAsk: { readonly ruleName: string; readonly reason: string } | undefined;
    for (const rule of this.listInternal()) {
      if (rule.stage !== stage) continue;
      if (!matchesHookPattern(rule.toolPattern, toolName, meta)) continue;
      if (rule.runner === 'command' || rule.runner === 'http' || rule.runner === 'prompt') continue;
      const t0 = Date.now();
      if (rule.action === 'allow') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: Date.now() - t0 });
        if (pendingAsk) continue;
        return { allowed: true, decision: 'allow', warnings, matchedAllowBy: rule.name };
      }
      if (rule.action === 'deny') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: Date.now() - t0, detail: rule.message });
        return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: rule.message };
      }
      if (rule.action === 'ask') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: Date.now() - t0, detail: rule.message });
        pendingAsk ??= { ruleName: rule.name, reason: rule.message };
        continue;
      }
      if (rule.action === 'warn') {
        warnings.push(`${rule.name}: ${rule.message}`);
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'warn', durationMs: Date.now() - t0, detail: rule.message });
      }
    }
    if (pendingAsk) {
      return { allowed: false, decision: 'ask', warnings, deniedBy: pendingAsk.ruleName, reason: pendingAsk.reason };
    }
    return { allowed: true, decision: 'allow', warnings };
  }

  /** Async hook runner supporting pattern, contained `command` (rich JSON output), SSRF-checked `http`, effect/event-path matchers, traces, and post-hook background execution. */
  async dispatchAsync(
    stage: HookStage,
    toolName: string,
    context?: {
      readonly cwd?: string | undefined;
      readonly sessionId?: string | undefined;
      readonly summary?: string | undefined;
      readonly input?: Readonly<Record<string, unknown>> | undefined;
      /** What went wrong, whole; the summary has the beginning. */
      readonly error?: string | undefined;
      readonly effectClass?: string | undefined;
      readonly eventPath?: string | undefined;
      readonly fetchImpl?: typeof fetch | undefined;
      readonly dnsLookupFn?: DnsLookupFn | undefined;
      readonly commandRunner?: HookCommandRunnerFn | undefined;
      readonly signal?: AbortSignal | undefined;
      /** The name of the program that makes this call, when it takes no other one for it. */
      readonly takesNoChange?: string | undefined;
    },
  ): Promise<HookDispatchResult> {
    const call = { stage, target: toolName, sessionId: context?.sessionId, signal: context?.signal };
    const warnings: string[] = [];
    const additionalContext: string[] = [];
    let updatedInput: Record<string, unknown> | undefined;
    const change = (rule: HookRule, made: Record<string, unknown>): void => {
      const leftOut = context?.takesNoChange && changeLeftOut(context.takesNoChange, { id: `hook_${rule.id}`, name: `The hook “${rule.name}”` }, context.input, made);
      if (!leftOut) updatedInput = { ...updatedInput, ...made };
      else if (context?.sessionId !== undefined) this.onWarning?.(context.sessionId, leftOut);
    };
    let pendingAsk: { readonly ruleName: string; readonly reason: string } | undefined;
    const warn = (rule: HookRule, reason: string, durationMs: number): void => {
      const text = `${rule.name}: ${reason}`;
      warnings.push(text);
      this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'warn', durationMs, detail: reason });
      if (context?.sessionId !== undefined) this.onWarning?.(context.sessionId, { id: `hook_${rule.id}`, text });
    };

    for (const rule of this.listInternal()) {
      // Re-verify live rule membership across async `await` boundaries so rules removed or
      // cleared during an earlier hook never execute commands, HTTP calls, prompts, or decisions.
      if (!this.rules.has(rule.id)) continue;
      if (rule.stage !== stage) continue;
      if (!matchesHookPattern(rule.toolPattern, toolName, context)) continue;

      if (this.disposeController.signal.aborted) {
        if (rule.asyncBackground && !stage.startsWith('pre-')) {
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: 0, detail: SWITCHED_OFF });
          continue;
        }
        const reason = SWITCHED_OFF;
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: reason });
        return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
      }

      const effectiveInput: Readonly<Record<string, unknown>> | undefined = updatedInput
        ? { ...(context?.input ?? {}), ...updatedInput }
        : context?.input;

      if (rule.runner === 'command') {
        const command = rule.command?.trim();
        if (!command) {
          const reason = 'The hook has no command to run.';
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const t0 = Date.now();
        let cwd: string;
        try {
          cwd = assertSafeWorkspaceDir(context?.cwd || process.cwd());
        } catch (err) {
          const reason = err instanceof Error ? err.message : 'Invalid hook workspace directory';
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: Date.now() - t0, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: `The hook's command can't run in this folder: ${reason}`, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const blockedReason = await this.isNeverRun?.(command, cwd, context?.signal);
        // It can take a while, and what happened meanwhile counts.
        if (!this.rules.has(rule.id)) continue;
        if (blockedReason && !context?.signal?.aborted) {
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: blockedReason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: `The hook's command was not run. ${blockedReason}`, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const stdinPayloadJson = JSON.stringify({
          stage,
          toolName,
          sessionId: context?.sessionId,
          summary: context?.summary,
          effectClass: context?.effectClass,
          eventPath: context?.eventPath,
          input: effectiveInput,
          error: context?.error,
        });
        const inputEnvJson = effectiveInput !== undefined ? JSON.stringify(effectiveInput) : undefined;
        const safeInputEnv = inputEnvJson && Buffer.byteLength(inputEnvJson, 'utf8') <= MAX_HOOK_VARIABLE_BYTES ? inputEnvJson : undefined;
        const boundary: 'host-allowed' | 'required' = this.requireOsContainment?.() ? 'required' : 'host-allowed';
        const runCmd = async (signal: AbortSignal) => (context?.commandRunner ?? runHookCommandWithStdin)(
          command,
          stdinPayloadJson,
          {
            cwd,
            ...(rule.timeout !== undefined ? { timeoutMs: timeoutMsOf(rule.timeout) } : {}),
            maxOutputBytes: MAX_HOOK_ANSWER_BYTES,
            boundary,
            sessionFolder: this.commandFolder?.(context?.sessionId),
            signal,
            env: {
              GV_HOOK_STAGE: stage,
              GV_HOOK_TOOL: toolName,
              ...(context?.sessionId ? { GV_HOOK_SESSION_ID: context.sessionId } : {}),
              ...(context?.effectClass ? { GV_HOOK_EFFECT: context.effectClass } : {}),
              ...(safeInputEnv !== undefined ? { GV_HOOK_INPUT: safeInputEnv } : {}),
            },
          },
        );
        if (rule.asyncBackground && !stage.startsWith('pre-')) {
          if (this.disposeController.signal.aborted || context?.signal?.aborted) {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: 0, detail: STOPPED_BEFORE });
            continue;
          }
          const { signal: bgSignal, cleanup: bgCleanup } = this.beginRun(rule, call);
          void runCmd(bgSignal)
            .catch(() => { /* fire-and-forget post hook */ })
            .finally(() => bgCleanup());
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'background', durationMs: 0 });
          continue;
        }
        if (this.disposeController.signal.aborted || context?.signal?.aborted) {
          const reason = this.disposeController.signal.aborted
            ? SWITCHED_OFF
            : STOPPED;
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const { signal: cmdSignal, cleanup: cmdCleanup } = this.beginRun(rule, call);
        let res;
        try {
          res = await runCmd(cmdSignal);
        } catch (err) {
          const dur = Date.now() - t0;
          if (!this.disposeController.signal.aborted && !context?.signal?.aborted && !this.rules.has(rule.id)) {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
            continue;
          }
          const reason = firstChars(err instanceof Error ? err.message : String(err), 300);
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: `The hook's command could not run: ${reason}`, ...(additionalContext.length ? { additionalContext } : {}) };
        } finally {
          cmdCleanup();
        }
        const dur = Date.now() - t0;
        if (res.aborted || cmdSignal.aborted) {
          const reason = this.disposeController.signal.aborted
            ? SWITCHED_OFF
            : cmdSignal.reason instanceof HookStoppedError
              ? cmdSignal.reason.message
              : STOPPED;
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        if (!this.rules.has(rule.id)) {
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
          continue;
        }
        if (res.timedOut) {
          const reason = tookTooLong(rule.timeout);
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        if (res.exitCode !== 0) {
          const reason = hookContext(res.stderr.trim() || res.stdout.trim() || rule.message);
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const looksLikeJsonOutput = res.stdout.replace(/^\uFEFF/, '').trimStart().startsWith('{');
        if (res.stdoutTruncated === true && (stage.startsWith('pre-') || looksLikeJsonOutput)) {
          const reason = `${HOOK_ANSWER_TOO_LONG}.`;
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const richParsed = parseRichHookJson(res.stdout);
        if (richParsed.kind === 'malformed') {
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: richParsed.reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: richParsed.reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        if (richParsed.kind === 'ok') {
          const rich = richParsed.value;
          if (rich.additionalContext) additionalContext.push(hookContext(rich.additionalContext));
          if (rich.updatedInput) change(rule, rich.updatedInput);
          if (rich.decision === 'deny' || rich.allow === false) {
            const reason = rich.reason ?? rule.message;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (rich.decision === 'ask') {
            const reason = rich.reason ?? rule.message;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: dur, detail: reason });
            pendingAsk ??= { ruleName: rule.name, reason };
            continue;
          }
          if (rich.decision === 'warn') {
            warn(rule, rich.reason ?? rule.message, dur);
            continue;
          }
        }
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: dur });
        continue;
      }

      if (rule.runner === 'http') {
        const url = this.secretStore
          ? this.secretStore.get(`hooks.url.${rule.id}`)?.trim()
          : rule.url?.trim();
        if (!url) {
          const reason = this.secretStore
            ? "The hook's address is no longer stored. Add the hook again."
            : 'The hook has no address to ask.';
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const isBackgroundHttp = Boolean(rule.asyncBackground && !stage.startsWith('pre-'));
        if (this.disposeController.signal.aborted || context?.signal?.aborted) {
          if (isBackgroundHttp) {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: 0, detail: STOPPED_BEFORE });
            continue;
          }
          const reason = this.disposeController.signal.aborted
            ? SWITCHED_OFF
            : STOPPED;
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const fetchImpl = context?.fetchImpl ?? fetch;
        const t0 = Date.now();
        let normalizedUrl: string;
        try {
          // Always enforce synchronous URL/SSRF validation before any DNS resolution or background dispatch
          if (rule.allowInternal === true) {
            normalizedUrl = assertSafeServiceBaseUrl(url, `the address of the hook "${rule.name}"`, { allowQuery: true });
          } else {
            const parsed = assertSafePublicHttpUrl(url);
            normalizedUrl = `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
          }
        } catch (err) {
          const dur = Date.now() - t0;
          const reason = whyNoUse(err, url, "The hook's address can't be used");
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const resolveDestination = async (signal: AbortSignal): Promise<ResolvedDestination> => {
          if (signal.aborted) {
            throw (signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? STOPPED)));
          }
          if (fetchImpl !== fetch && !context?.dnsLookupFn) {
            return { url: new URL(normalizedUrl), addresses: [] };
          }
          return rule.allowInternal === true
            ? resolveSafeServiceDestination(normalizedUrl, `the address of the hook "${rule.name}"`, {
                allowQuery: true,
                ...(context?.dnsLookupFn ? { dnsLookupFn: context.dnsLookupFn } : {}),
                signal,
              })
            : resolveSafePublicDestination(normalizedUrl, context?.dnsLookupFn, { signal });
        };
        const httpBody = JSON.stringify({
          stage,
          toolName,
          sessionId: context?.sessionId,
          summary: context?.summary,
          effectClass: context?.effectClass,
          eventPath: context?.eventPath,
          input: effectiveInput,
          error: context?.error,
        });
        const invokeHttp = async (safeDest: ResolvedDestination, signal: AbortSignal): Promise<Response> => {
          if (signal.aborted) {
            throw (signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? STOPPED)));
          }
          const headers = { 'content-type': 'application/json' };
          if (fetchImpl === fetch && safeDest.addresses.length > 0) {
            const pinnedResp = await pinnedHttpRequestAnyAddress(safeDest.url, safeDest.addresses, {
              method: 'POST',
              headers,
              body: httpBody,
              signal,
              isOpenEnded: true,
            });
            if (pinnedResp.status >= 300 && pinnedResp.status < 400) {
              await pinnedResp.body?.cancel().catch(() => {});
              throw new Error(`it sends requests on to another one (HTTP ${pinnedResp.status}), which is not followed.`);
            }
            return pinnedResp;
          }
          return fetchImpl(safeDest.url.toString(), {
            method: 'POST',
            redirect: 'error',
            headers,
            signal,
            body: httpBody,
          });
        };
        if (isBackgroundHttp) {
          const { signal: bgSignal, cleanup: bgCleanup } = this.beginRun(rule, call, tookTooLong(rule.timeout));
          void (async () => {
            const safeDest = await resolveDestination(bgSignal);
            if (this.disposeController.signal.aborted || bgSignal.aborted || !this.rules.has(rule.id)) {
              return;
            }
            const r = await invokeHttp(safeDest, bgSignal);
            await r.body?.cancel().catch(() => {});
          })()
            .catch(() => {})
            .finally(() => bgCleanup());
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'background', durationMs: 0 });
          continue;
        }
        const { signal: httpSignal, cleanup: httpCleanup } = this.beginRun(rule, call, tookTooLong(rule.timeout));
        try {
          let safeDest: ResolvedDestination;
          try {
            safeDest = await resolveDestination(httpSignal);
          } catch (err) {
            const dur = Date.now() - t0;
            if (!this.disposeController.signal.aborted && !context?.signal?.aborted && !this.rules.has(rule.id)) {
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
              continue;
            }
            const reason = whyNoUse(err, url, "The hook's address can't be used", httpSignal);
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (this.disposeController.signal.aborted || context?.signal?.aborted) {
            const dur = Date.now() - t0;
            const reason = this.disposeController.signal.aborted
              ? SWITCHED_OFF
              : STOPPED;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (!this.rules.has(rule.id)) {
            const dur = Date.now() - t0;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
            continue;
          }
          let resp: Response;
          try {
            resp = await invokeHttp(safeDest, httpSignal);
          } catch (err) {
            const dur = Date.now() - t0;
            if (!this.disposeController.signal.aborted && !context?.signal?.aborted && !this.rules.has(rule.id)) {
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
              continue;
            }
            const reason = whyNoUse(err, url, "The hook's address gave no answer", httpSignal);
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          const dur = Date.now() - t0;
          if (this.disposeController.signal.aborted || context?.signal?.aborted) {
            await resp.body?.cancel().catch(() => {});
            const reason = this.disposeController.signal.aborted
              ? SWITCHED_OFF
              : STOPPED;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (!this.rules.has(rule.id)) {
            await resp.body?.cancel().catch(() => {});
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
            continue;
          }
          if (!resp.ok) {
            await resp.body?.cancel().catch(() => {});
            const reason = `The hook's address answered with an error (HTTP ${resp.status}).`;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          const mediaType = extractMediaType(resp.headers.get('content-type'));
          const isJsonResp = isJsonHookMediaType(mediaType);
          if (isJsonResp) {
            let parsed: unknown;
            try {
              parsed = parseJsonExactly((await readBoundedTextStrict(resp, MAX_HOOK_ANSWER_BYTES, 'The answer of the hook')).trim() || '{}');
            } catch (err) {
              const bodyDur = Date.now() - t0;
              if (!this.disposeController.signal.aborted && !context?.signal?.aborted && !this.rules.has(rule.id)) {
                this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: bodyDur, detail: REMOVED });
                continue;
              }
              const reason = err instanceof SyntaxError ? unreadable('its JSON is not valid.') : whyNoUse(err, url, "The hook gave an answer that can't be read", httpSignal);
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: bodyDur, detail: reason });
              return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
            }
            const validated = validateRichHookPayload(parsed);
            if (this.disposeController.signal.aborted || context?.signal?.aborted) {
              const reason = this.disposeController.signal.aborted
                ? SWITCHED_OFF
                : STOPPED;
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
              return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
            }
            if (!this.rules.has(rule.id)) {
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
              continue;
            }
            if (validated.kind === 'malformed') {
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: validated.reason });
              return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: validated.reason, ...(additionalContext.length ? { additionalContext } : {}) };
            }
            const data = validated.value;
            if (data.additionalContext) additionalContext.push(hookContext(data.additionalContext));
            if (data.updatedInput) change(rule, data.updatedInput);
            if (data.allow === false || data.decision === 'deny') {
              const reason = data.reason ?? rule.message;
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
              return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
            }
            if (data.decision === 'ask') {
              const reason = data.reason ?? rule.message;
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: dur, detail: reason });
              pendingAsk ??= { ruleName: rule.name, reason };
              continue;
            }
            if (data.decision === 'warn') {
              warn(rule, data.reason ?? rule.message, dur);
              continue;
            }
          } else {
            await resp.body?.cancel().catch(() => {});
            if (stage.startsWith('pre-')) {
              const reason = unreadable(`it is not JSON but "${mediaType}".`);
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
              return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
            }
          }
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: dur });
          continue;
        } finally {
          httpCleanup();
        }
      }

      if (rule.runner === 'prompt') {
        if (this.disposeController.signal.aborted || context?.signal?.aborted) {
          const reason = this.disposeController.signal.aborted
            ? SWITCHED_OFF
            : STOPPED;
          this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: reason });
          return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
        }
        const port = this.judgmentPort?.();
        if (!port) {
          // Without a System One port, fail-closed for deny/ask rules and NEVER silently auto-allow
          if (rule.action === 'deny') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: NOT_ASKED });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: rule.message, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (rule.action === 'ask') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: 0, detail: NOT_ASKED });
            pendingAsk ??= { ruleName: rule.name, reason: rule.message };
          }
          continue;
        }
        const t0 = Date.now();
        const { signal, cleanup } = this.beginRun(rule, call, tookTooLong(rule.timeout));
        try {
          const updatedInputSummary = updatedInput !== undefined
            ? firstChars(JSON.stringify(effectiveInput), 2_000)
            : undefined;
          const promptSummary = updatedInputSummary !== undefined
            ? (context?.summary ? `${context.summary}\nUpdated input: ${updatedInputSummary}` : `Updated input: ${updatedInputSummary}`)
            : (context?.summary ?? '');
          const run = await hookContractSearchBattery.run(
            port,
            {
              ruleDescription: rule.message,
              toolName,
              summary: promptSummary,
            },
            { site: 'mod-hooks.prompt-rule', signal },
          );
          const dur = Date.now() - t0;
          if (this.disposeController.signal.aborted || context?.signal?.aborted) {
            const reason = this.disposeController.signal.aborted
              ? SWITCHED_OFF
              : STOPPED;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (!this.rules.has(rule.id)) {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
            continue;
          }
          const reading = run.readings.applies;
          if (reading.outcome !== 'act') {
            // Abstain / uncertainty: fail-closed for deny/ask rules, skip allow/warn rules
            if (rule.action === 'deny') {
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: NOT_SURE });
              return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: rule.message, ...(additionalContext.length ? { additionalContext } : {}) };
            }
            if (rule.action === 'ask') {
              this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: dur, detail: NOT_SURE });
              pendingAsk ??= { ruleName: rule.name, reason: rule.message };
              continue;
            }
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur });
            continue;
          }
          if (reading.verdict !== 'yes') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur });
            continue;
          }
        } catch {
          const dur = Date.now() - t0;
          if (this.disposeController.signal.aborted || context?.signal?.aborted) {
            const reason = this.disposeController.signal.aborted
              ? SWITCHED_OFF
              : STOPPED;
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: reason });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (!this.rules.has(rule.id)) {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'skip', durationMs: dur, detail: REMOVED });
            continue;
          }
          if (rule.action === 'deny') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: dur, detail: NOT_ASKED });
            return { allowed: false, decision: 'deny', warnings, deniedBy: rule.name, reason: rule.message, ...(additionalContext.length ? { additionalContext } : {}) };
          }
          if (rule.action === 'ask') {
            this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: dur, detail: NOT_ASKED });
            pendingAsk ??= { ruleName: rule.name, reason: rule.message };
          }
          continue;
        } finally {
          cleanup();
        }
      }

      if (rule.action === 'allow') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'allow', durationMs: 0 });
        if (pendingAsk) continue;
        return {
          allowed: true,
          decision: 'allow',
          warnings,
          matchedAllowBy: rule.name,
          ...(updatedInput ? { updatedInput } : {}),
          ...(additionalContext.length ? { additionalContext } : {}),
        };
      }
      if (rule.action === 'deny') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'deny', durationMs: 0, detail: rule.message });
        return {
          allowed: false,
          decision: 'deny',
          warnings,
          deniedBy: rule.name,
          reason: rule.message,
          ...(additionalContext.length ? { additionalContext } : {}),
        };
      }
      if (rule.action === 'ask') {
        this.recordTrace({ ruleId: rule.id, ruleName: rule.name, stage, target: toolName, decision: 'ask', durationMs: 0, detail: rule.message });
        pendingAsk ??= { ruleName: rule.name, reason: rule.message };
        continue;
      }
      if (rule.action === 'warn') warn(rule, rule.message, 0);
    }
    if (pendingAsk) {
      return {
        allowed: false,
        decision: 'ask',
        warnings,
        deniedBy: pendingAsk.ruleName,
        reason: pendingAsk.reason,
        ...(updatedInput ? { updatedInput } : {}),
        ...(additionalContext.length ? { additionalContext } : {}),
      };
    }
    return {
      allowed: true,
      decision: 'allow',
      warnings,
      ...(updatedInput ? { updatedInput } : {}),
      ...(additionalContext.length ? { additionalContext } : {}),
    };
  }
}

export function createHooksModule(
  engineOrDb?: HookChainEngine | Database,
  onEngineReady?: (engine: HookChainEngine | null) => void,
  options?: {
    readonly isNeverRun?: NeverRunCheck | undefined;
    readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
    readonly secretStore?: HookSecretStore | undefined;
    readonly requireOsContainment?: (() => boolean) | undefined;
    readonly commandFolder?: ((sessionId?: string) => string | undefined) | undefined;
    readonly onWarning?: ((sessionId: string, warning: RuleWarning) => void) | undefined;
    readonly onRun?: HookRunWatcher | undefined;
  },
): GoodVibesModule {
  let engine: HookChainEngine | undefined = engineOrDb instanceof HookChainEngine ? engineOrDb : undefined;
  const db = engineOrDb && !(engineOrDb instanceof HookChainEngine) ? engineOrDb : undefined;
  const getEngine = (): HookChainEngine => {
    engine ??= new HookChainEngine(db, options);
    return engine;
  };
  return defineModule({
    manifest: {
      id: 'mod-hooks',
      name: 'Lifecycle Hooks',
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'Pre/post tool and turn hook rules supporting effect/event-path matchers, rich JSON decisions, bounded trace logs, and async post-hooks',
      capabilities: ['hooks.register', 'hooks.list', 'hooks.update', 'hooks.remove', 'hooks.dispatch', 'hooks.traces'],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables(['mod_hooks', 'mod_hook_traces']);
      const eng = getEngine();
      eng.onListChanged = () => ctx.listChanged?.('hooks');
      onEngineReady?.(eng);
      ctx.registerRpc({
        method: 'hooks.register',
        riskClass: 'admin',
        description: 'Register a lifecycle hook rule (asyncBackground forbidden on pre-* stages)',
        inputSchema: z.object({
          name: z.string().min(1),
          stage: HOOK_STAGE_SCHEMA,
          toolPattern: z.string().min(1),
          action: z.enum(['allow', 'deny', 'warn', 'ask']),
          message: z.string().min(1),
          priority: z.number().int().optional(),
          runner: z.enum(['pattern', 'command', 'http', 'prompt']).optional(),
          command: z.string().optional(),
          url: z.string().url().optional(),
          asyncBackground: z.boolean().optional(),
          allowInternal: z.boolean().optional(),
          timeout: HOOK_TIMEOUT_SCHEMA.optional(),
        }).superRefine((val, issueCtx) => {
          if (val.runner === 'command' && !val.command?.trim()) {
            issueCtx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['command'],
              message: 'Hook with runner "command" requires a non-empty command',
            });
          }
          if (val.runner === 'http' && !val.url?.trim()) {
            issueCtx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['url'],
              message: 'Hook with runner "http" requires a valid url',
            });
          }
        }),
        handler: async (p) => eng.register(p),
      });
      ctx.registerRpc({
        method: 'hooks.list',
        riskClass: 'admin',
        description: 'List registered lifecycle hook rules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ rules: eng.list() }),
      });
      ctx.registerRpc({
        method: 'hooks.update',
        riskClass: 'admin',
        description: 'Set the seconds after which a lifecycle hook is ended. With timeout null it runs to its end.',
        inputSchema: z.object({ id: z.string().min(1), timeout: HOOK_TIMEOUT_SCHEMA.nullable() }),
        handler: async (p) => eng.changeTimeout(p.id, p.timeout),
      });
      ctx.registerRpc({
        method: 'hooks.remove',
        riskClass: 'admin',
        description: 'Remove a lifecycle hook rule',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: eng.remove(p.id) }),
      });
      ctx.registerRpc({
        method: 'hooks.dispatch',
        riskClass: 'admin',
        description: 'Dispatch a hook stage across all pattern, command, HTTP, and prompt rules',
        inputSchema: z.object({
          stage: HOOK_STAGE_SCHEMA,
          toolName: z.string().min(1),
          cwd: z.string().optional(),
          sessionId: z.string().optional(),
          summary: z.string().optional(),
          input: z.record(z.unknown()).optional(),
          effectClass: z.string().optional(),
          eventPath: z.string().optional(),
        }),
        handler: async (p) => eng.dispatchAsync(p.stage, p.toolName, {
          cwd: p.cwd, sessionId: p.sessionId, summary: p.summary,
          input: p.input, effectClass: p.effectClass, eventPath: p.eventPath,
        }),
      });
      ctx.registerRpc({
        method: 'hooks.traces',
        riskClass: 'admin',
        description: 'Inspect recent hook execution traces',
        inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
        handler: async (p) => ({ traces: eng.listTraces(p?.limit ?? 50) }),
      });
      ctx.registerTool?.({
        name: 'hooks_list',
        description: 'List the hooks of the user, which run by themselves before or after a tool or a reply, and what they did lately.',
        riskClass: 'admin',
        inputSchema: z.object({ runs: z.number().int().min(0).max(100).optional().describe('How many of the last runs, 20 without it') }),
        activityLabel: () => 'Listing the hooks',
        execute: async (input) => {
          const rules = eng.list();
          const runs = eng.listTraces((input as { runs?: number }).runs ?? 20);
          const said = (text: string | undefined): string => (text ? `: ${text}` : '');
          return {
            output: [
              rules.length === 0 ? 'There are no hooks.' : `Hooks (${rules.length}):`,
              ...rules.map((rule) => `- ${rule.name} [${rule.id}] ${hookText(rule)}${said(rule.command ?? rule.url ?? rule.message)}`),
              ...(runs.length === 0 ? [] : ['', 'Last runs, the newest first:']),
              ...runs.map((run) => `- ${new Date(run.createdAt).toISOString()} ${run.ruleName}: ${pastHookRunText(run)}${said(run.detail)}`),
            ].join('\n'),
            detail: `${rules.length} hooks`,
          };
        },
      });
    },
    dispose() {
      onEngineReady?.(null);
      engine?.dispose();
      engine = undefined;
    },
  });
}
