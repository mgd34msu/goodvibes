import { withAdmittedToolDecision } from '../gate/admitted-decision.js';
import { withExternalOperationSource } from '../permissions/external-operation-scope.js';
import type { ConversationManager } from './conversation.js';
import { assertDecisionAvailable } from '../routing/decision-availability.js';
import { isClassicOperation } from '../runtime/decision-policy.js';
import { WorkspaceRestrictedError } from '../runtime/workspace-trust.js';
import { decisionModelPolicyState } from '@goodvibes/engine/errors';
import { currentExecutionMode, isYoloExecution, withExecutionMode } from '../gate/execution-context.js';
import { randomUUID } from 'node:crypto';
import { captureAutonomousChoices, type AutonomousToolSource } from '../permissions/autonomous.js';
import { ToolInputError, UnknownPreparedToolError } from '../tools/preparation-error.js';
import type { PreparedToolCall } from '../tools/registry.js';
import { describeToolInputProjectionProblem, ToolInputProjectionError, type ProjectedToolCall } from '../tools/input-projection.js';
import type { AutonomousChoiceProjection } from '../permissions/autonomous-input-projection.js';
import { isAuthenticAutonomousAdmission, type AutonomousPermissionAdmission } from '../permissions/manager.js';
import type { TurnHookOwner } from '../hooks/turn-ownership.js';
import { hookPointBlocks } from '../hooks/contracts.js';
import { ToolError, PermissionError } from '../types/errors.js';
import type { HookEvent, HookEventPath, HookResult } from '../hooks/types.js';
import type { ToolCall, ToolDefinition, ToolResult } from '../types/tools.js';
import type { ToolRegistry } from '../tools/registry.js';
import type { ConfigManager } from '../config/manager.js';
import type { PermissionManager } from '../permissions/manager.js';
import { buildDenialErrorMessage, toolDecisionOf } from '../permissions/denial.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import {
  emitGateDecision,
  emitGateRequested,
  emitBudgetExceededCost,
  emitBudgetExceededMs,
  emitBudgetExceededTokens,
  emitToolCancelled,
  emitToolExecuting,
  emitToolFailed,
  emitToolPermissioned,
  emitToolReconciled,
  emitToolReceived,
  emitToolSucceeded,
  toToolResultSummary,
} from '../runtime/emitters/index.js';
import { buildSyntheticResult, describeReconciledCalls, detectUnresolvedToolCalls, type ReconciliationReason } from './tool-reconciliation.js';
import { logger } from '../utils/logger.js';
import { extractPathArgs } from '../runtime/permissions/rules/path-scope.js';
import { summarizeError } from '../utils/error-display.js';
import { DEFAULT_CEILING_TOKENS, capToolText } from '../runtime/tools/output-policy.js';
import { redactDiagnosticText } from '../utils/redaction.js';
import { withheldFieldKind } from '../utils/field-kind-reading.js';
import { isProtectedJudgmentKey } from '../gate/judgment-input.js';
import { withCostOriginAsync, mcpServerOfToolName } from '../runtime/cost/cost-origin.js';
import { AdmittedLanes, DEFAULT_MAX_PARALLEL_TOOL_CALLS, planToolBatch, runBounded, toolCallLane, type ToolCallLane } from './tool-batch.js';
import { applyPostToolHookResult } from '../hooks/dispatch-helpers.js';

/** Event payloads leave the process; hook and permission messages can quote secrets from arguments. */
function redactedErrorResult<T extends { readonly error?: string | undefined }>(result: T): T {
  return { ...result, error: redactDiagnosticText(result.error ?? '') };
}

const PREVIEW_MAX_JSON_BYTES = 256 * 1024;
const PREVIEW_MAX_NESTED_JSON_BYTES = 64 * 1024;
const PREVIEW_MAX_OBJECT_KEYS_SCAN = 1024;
const PREVIEW_TEXT_WINDOW = 512;

const CARD_PARENT_SEGMENTS: ReadonlySet<string> = new Set([
  'card', 'cards', 'paymentcard', 'paymentcards', 'creditcard', 'creditcards',
  'debitcard', 'debitcards', 'cardmaterial',
]);
const CARD_LEAF_SEGMENTS: ReadonlySet<string> = new Set([
  'number', 'pan', 'expiry', 'expirymonth', 'expiryyear', 'expmonth', 'expyear',
  'cvv', 'cvc', 'csc', 'securitycode', 'cardholdername', 'ccname',
]);
const SIBLING_KEY_NAMES: ReadonlySet<string> = new Set([
  'key', 'name', 'field', 'header', 'env', 'var', 'setting',
  'configkey', 'secretkey', 'credentialkey',
]);
const SIBLING_VALUE_NAMES: ReadonlySet<string> = new Set([
  'value', 'val', 'data', 'raw', 'text', 'content',
  'newvalue', 'oldvalue', 'previousvalue', 'rawvalue',
]);
const PREVIEW_MAX_PATH_CONTEXTS = 8;

function normalizeKeyToken(segment: string): string {
  return segment.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function splitPreviewKeySegments(key: string): string[] {
  return key.split(/[.\[\]\/:]+/).filter(Boolean);
}

function protectedPreviewKeyKindForPrefix(key: string, pathPrefix: readonly string[]): 'secret' | 'owner_profile' | undefined {
  const keySegments = splitPreviewKeySegments(key);
  const rawSegments = [...pathPrefix, ...keySegments];
  const normalizedSegments = rawSegments.map(normalizeKeyToken).filter(Boolean);
  // Check card parent + leaf path semantics matching utils/redaction.ts.
  const leaf = normalizedSegments.at(-1);
  if (leaf !== undefined && CARD_LEAF_SEGMENTS.has(leaf)) {
    for (let i = 0; i < normalizedSegments.length - 1; i += 1) {
      if (CARD_PARENT_SEGMENTS.has(normalizedSegments[i]!)) return 'secret';
    }
  }
  const candidates = new Set<string>([key, normalizeKeyToken(key)]);
  for (let i = 0; i < rawSegments.length; i += 1) {
    const tailDot = rawSegments.slice(i).join('.');
    const tailFlat = rawSegments.slice(i).map(normalizeKeyToken).join('');
    candidates.add(rawSegments[i]!);
    candidates.add(tailDot);
    candidates.add(tailFlat);
  }
  let profileMatch = false;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const kind = withheldFieldKind(candidate);
    if (kind === 'secret') return 'secret';
    if (isProtectedJudgmentKey(candidate)) return 'secret';
    if (kind === 'owner_profile') profileMatch = true;
  }
  return profileMatch ? 'owner_profile' : undefined;
}

function protectedPreviewKeyKind(key: string, pathContexts: readonly (readonly string[])[]): 'secret' | 'owner_profile' | undefined {
  let profileMatch = false;
  for (const prefix of pathContexts) {
    const kind = protectedPreviewKeyKindForPrefix(key, prefix);
    if (kind === 'secret') return 'secret';
    if (kind === 'owner_profile') profileMatch = true;
  }
  return profileMatch ? 'owner_profile' : undefined;
}

/**
 * Redact a bounded string window safely: when truncating past PREVIEW_TEXT_WINDOW,
 * cut cleanly at the last whitespace boundary so a credential straddling the
 * 512-char edge cannot be chopped below its minimum matcher length and survive.
 * If there is no whitespace within the window of an overlong string, redact up
 * to 2x the window and fail closed if the token still crosses that boundary.
 */
function redactBoundedPreviewText(text: string): string {
  if (text.length <= PREVIEW_TEXT_WINDOW) return redactDiagnosticText(text);
  const head = text.slice(0, PREVIEW_TEXT_WINDOW);
  let lastSpace = -1;
  for (let i = head.length - 1; i >= 0; i -= 1) {
    if (/\s/.test(head[i]!)) { lastSpace = i; break; }
  }
  if (lastSpace > 0) {
    return redactDiagnosticText(head.slice(0, lastSpace));
  }
  if (text.length <= PREVIEW_TEXT_WINDOW * 2) {
    return redactDiagnosticText(text);
  }
  // Single unbroken >1024-char token: fail closed rather than slicing mid-secret.
  return '[REDACTED]';
}

function redactPreviewJsonValue(
  value: unknown,
  depth = 0,
  pathContexts: readonly (readonly string[])[] = [[]],
): unknown {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      if (depth >= 4) return '[...]';
      if (value.length > PREVIEW_MAX_NESTED_JSON_BYTES) return '[REDACTED]';
      try {
        const nested: unknown = JSON.parse(trimmed);
        const redactedNested = redactPreviewJsonValue(nested, depth + 1, pathContexts);
        const serialized = JSON.stringify(redactedNested);
        if (typeof serialized === 'string') return serialized;
      } catch {
        // Not valid JSON; fall through to bounded diagnostic redaction.
      }
    }
    return redactBoundedPreviewText(value);
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (depth >= 4) return '[...]';
  if (Array.isArray(value)) return value.slice(0, 8).map((entry) => redactPreviewJsonValue(entry, depth + 1, pathContexts));
  if (typeof value !== 'object') return '[REDACTED]';
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length > PREVIEW_MAX_OBJECT_KEYS_SCAN) return '[REDACTED]';

  let siblingProtected: 'secret' | 'owner_profile' | undefined;
  const siblingExtraPrefixes: string[][] = [];
  for (const k of keys) {
    const v = record[k];
    const normK = normalizeKeyToken(k);
    if (normK === 'secret' && v === true) {
      siblingProtected = 'secret';
      break;
    }
    if (typeof v === 'string' && SIBLING_KEY_NAMES.has(normK)) {
      const kind = protectedPreviewKeyKind(v, pathContexts);
      if (kind === 'secret') {
        siblingProtected = 'secret';
        break;
      }
      if (kind === 'owner_profile') {
        siblingProtected = 'owner_profile';
      }
      const vSegments = splitPreviewKeySegments(v);
      if (vSegments.length > 0 && siblingExtraPrefixes.length < PREVIEW_MAX_PATH_CONTEXTS) {
        siblingExtraPrefixes.push(vSegments);
      }
    }
  }

  const out = Object.create(null) as Record<string, unknown>;
  let count = 0;
  let collisionCounter = 0;
  for (const k of keys) {
    if (count++ >= 16) break;
    const v = record[k];
    const safeKeyBase = redactBoundedPreviewText(k);
    const keyWasRedacted = safeKeyBase !== k;
    let outputKey = safeKeyBase;
    while (Object.prototype.hasOwnProperty.call(out, outputKey)) {
      outputKey = `${safeKeyBase}#${++collisionCounter}`;
    }
    const normK = normalizeKeyToken(k);
    const isSiblingValue = SIBLING_VALUE_NAMES.has(normK);
    const keyKind = protectedPreviewKeyKind(k, pathContexts)
      ?? (siblingProtected && isSiblingValue ? siblingProtected : undefined);
    let safeVal: unknown;
    if (keyWasRedacted || keyKind === 'secret') {
      safeVal = '[REDACTED]';
    } else if (keyKind === 'owner_profile') {
      safeVal = '[REDACTED_PROFILE]';
    } else {
      const kSegments = splitPreviewKeySegments(k);
      const nextContexts: string[][] = [];
      if (isSiblingValue && siblingExtraPrefixes.length > 0) {
        // Omit the wrapper key (e.g. `value`) so child keys resolve directly
        // under the sibling key path (e.g. `surfaces.ntfy` + `topic`).
        for (const extra of siblingExtraPrefixes) {
          for (const ctx of pathContexts) {
            if (nextContexts.length < PREVIEW_MAX_PATH_CONTEXTS) {
              nextContexts.push([...ctx, ...extra]);
            }
          }
        }
      }
      for (const ctx of pathContexts) {
        if (nextContexts.length < PREVIEW_MAX_PATH_CONTEXTS) {
          nextContexts.push([...ctx, ...kSegments]);
        }
      }
      safeVal = redactPreviewJsonValue(v, depth + 1, nextContexts);
    }
    Object.defineProperty(out, outputKey, {
      value: safeVal,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Event previews leave the process and tool output or errors can echo a token:
 * for bounded JSON tool outputs (including JSON error bodies), redact
 * structurally before truncating so slicing at 512 chars does not break an
 * outer JSON quote into a spurious `[REDACTED]`; fail closed on oversized JSON
 * containers rather than falling back to non-structural text redaction.
 */
function redactedToolResultSummary(
  result: Parameters<typeof toToolResultSummary>[0],
): ReturnType<typeof toToolResultSummary> {
  const summary = toToolResultSummary(result);
  const source = result.success ? (result.output ?? '') : (result.error ?? 'unknown error');
  const trimmed = source.trim();
  const looksJson = summary.kind === 'json' || trimmed.startsWith('{') || trimmed.startsWith('[');
  if (looksJson) {
    if (source.length > PREVIEW_MAX_JSON_BYTES) {
      return { ...summary, preview: '[REDACTED]' };
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const redacted = redactPreviewJsonValue(parsed);
      const serialized = JSON.stringify(redacted);
      if (typeof serialized === 'string') {
        return { ...summary, preview: serialized.slice(0, 100) };
      }
    } catch {
      // Not valid JSON; fall through to plain-text diagnostic redaction.
    }
  }
  return { ...summary, preview: redactBoundedPreviewText(source).slice(0, 100) };
}

type HookDispatcherLike = {
  fire(event: HookEvent): Promise<HookResult>;
};

// Replay identity belongs to the actual permission manager, just like its
// autonomousClaims/autonomousEpochs. Retain only protocol references, never
// requests or arguments. A call id can come back only within its own turn, and
// a session runs one turn at a time, so a session keeps the identities of its
// current turn and the one before it; older turns can never present a call
// again. The WeakMap releases everything when the manager becomes unreachable.
// A session's identities go with the session: when it is removed (a web chat deleted,
// forgetAutonomousInvocationSession), and in any case the sessions are bounded by count (the
// least recently used goes first, past RETAINED_SESSIONS): a long-lived manager (the daemon's)
// serves every chat, schedule and hosted run, and without this each session ever served kept
// two Maps (its turns and its calls) for the life of the process. A session evicted by the count
// has had no tool call while thousands of others had theirs: its turn is over.
const autonomousInvocationSources = new WeakMap<object, Map<string, Map<string, Map<string, string>>>>();
const RETAINED_TURNS_PER_SESSION = 2;
const RETAINED_SESSIONS = 4_096;
/** Each manager's table of sessions, so a removed session is let go from all of them. */
const sessionTables = new Set<WeakRef<Map<string, Map<string, Map<string, string>>>>>();

/** The session was removed (its record deleted): the identities of its tool calls go with it. */
export function forgetAutonomousInvocationSession(session: string): void {
  for (const ref of sessionTables) {
    const table = ref.deref();
    if (!table) { sessionTables.delete(ref); continue; }
    table.delete(session);
  }
}

function autonomousInvocationSource(manager: object, session: string, turn: string, call: string): string {
  // Admit the original references before lookup, even on an existing tuple.
  // A generated opaque ref must never conceal unsafe caller identity input.
  if (!isYoloExecution()) captureAutonomousChoices({ resumeConditions: [
    { id: session, revision: turn }, { id: call, revision: 'tool-call' },
  ] });
  let sessions = autonomousInvocationSources.get(manager);
  if (!sessions) { sessions = new Map(); autonomousInvocationSources.set(manager, sessions); sessionTables.add(new WeakRef(sessions)); }
  let turns = sessions.get(session);
  // Most recently used last: the count bound lets the least recently used session go.
  if (turns) sessions.delete(session);
  else turns = new Map();
  sessions.set(session, turns);
  while (sessions.size > RETAINED_SESSIONS) sessions.delete(sessions.keys().next().value!);
  let calls = turns.get(turn);
  if (!calls) {
    calls = new Map(); turns.set(turn, calls);
    // Maps keep insertion order: the first key is the oldest turn.
    while (turns.size > RETAINED_TURNS_PER_SESSION) turns.delete(turns.keys().next().value!);
  }
  let source = calls.get(call);
  if (!source) { source = randomUUID(); calls.set(call, source); }
  return source;
}

/**
 * Prefers `checkDetailed()` (carries `modifiedArgs` for per-hunk edit
 * approval) but falls back to the boolean-only `check()` for any caller
 * that injects a duck-typed permission manager stub without it (e.g. test
 * doubles built before `checkDetailed` existed). Mirrors the same
 * defensive duck-typing already used by the phased tool executor's
 * permission phase.
 */
async function resolvePermissionCheck(
  permissionManager: Pick<PermissionManager, 'checkDetailed' | 'check'> | { check: PermissionManager['check'] },
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  hookOwner?: TurnHookOwner,
  definition?: ToolDefinition,
  ownerAsk?: string,
): Promise<import('../permissions/types.js').PermissionCheckResult> {
  const manager = permissionManager as {
    checkDetailed?: PermissionManager['checkDetailed'];
    check: PermissionManager['check'];
  };
  const options = { signal, hookOwner, ...(definition ? { definition } : {}), ...(ownerAsk !== undefined ? { ownerAsk } : {}) };
  if (typeof manager.checkDetailed === 'function') {
    return manager.checkDetailed(toolName, args, undefined, options);
  }
  const approved = await manager.check(toolName, args, undefined, options);
  return {
    approved,
    persisted: false,
    sourceLayer: approved ? 'config_policy' : 'user_prompt',
    reasonCode: approved ? 'config_allow' : 'user_denied',
    analysis: {
      classification: 'generic',
      riskLevel: 'medium',
      summary: `Permission ${approved ? 'approved' : 'denied'} for ${toolName}`,
      reasons: [],
    },
  };
}

/** The category the gate classes a call under, for its request event; 'delegate' when the manager cannot say. */
function gateCategory(permissionManager: object, toolName: string, args: Record<string, unknown>, registry?: ToolRegistry): string {
  const manager = permissionManager as Partial<Pick<PermissionManager, 'getCategory'>>;
  if (typeof manager.getCategory !== 'function') return 'delegate';
  const definition = registry && typeof registry.definitionOf === 'function' ? registry.definitionOf(toolName) : undefined;
  return manager.getCategory(toolName, args, definition);
}

type EmitterContextFactory = (turnId: string) => import('../runtime/emitters/index.js').EmitterContext;

export type ToolExecutionDeps = {
  /** Trusted native lifecycle decorator over the same shared recorded transport. */
  autonomousPort?: ((port: import('@goodvibes/judgment').JudgmentPort) => import('@goodvibes/judgment').JudgmentPort) | undefined;
  /** Current source supplied by the real turn/contract owner. Required for autonomous execution. */
  autonomousSource?: (() => AutonomousToolSource) | undefined;
  hookOwner?: TurnHookOwner | undefined;
  /** This execution's immutable whole-turn signal, never a later turn's controller. */
  turnSignal?: AbortSignal | undefined;
  /** Additive caller observation restriction; never execution permission. */
  assertCurrent?: (() => void) | undefined;
  /** Retain each actual settled receipt even when a later call or hook aborts the batch. */
  onToolSettled?: ((result: ToolResult) => void) | undefined;
  toolRegistry: ToolRegistry;
  /** Without `admitAutonomous` and `autonomousPreparation` each call is asked through `checkDetailed` (an embedding's own gate). */
  permissionManager: Pick<PermissionManager, 'checkDetailed' | 'check'>
    & Partial<Pick<PermissionManager, 'admitAutonomous' | 'autonomousPreparation' | 'prepareAutonomousOwner' | 'projectAutonomousChoices' | 'releaseAutonomousChoices' | 'retireAutonomousSource' | 'getMode' | 'captureExecutionMode'>>;
  hookDispatcher: HookDispatcherLike | null;
  runtimeBus: RuntimeEventBus | null;
  sessionId: string;
  emitterContext: EmitterContextFactory;
  /**
   * Called once per executed tool with (toolName, resolved args, success) so a
   * code-index reindex scheduler can debounce an incremental reindex of touched files. Invoked
   * for BOTH success and failure (the scheduler no-ops on failure); never awaited, it must not
   * block the tool-result path.
   */
  onToolExecuted?: ((toolName: string, args: Record<string, unknown>, success: boolean) => void) | undefined;
  /** Handed to each tool body: a tool that reports progress tells the caller it is still working (liveness). */
  onProgress?: ((note?: string) => void) | undefined;
  /**
   * Per-call cancellation seam: `open(callId)` yields the AbortSignal passed to
   * the tool body (registering the call as cancellable), `close(callId)`
   * retires it once the call settles. A cancel of ONE call aborts only that
   * call's signal, other calls in the batch and the turn itself continue.
   * Optional/undefined preserves the previous uncancellable behavior.
   */
  toolCallSignals?: {
    open(callId: string): AbortSignal;
    close(callId: string): void;
  } | undefined;
  /**
   * Per-call budget (`runtime.toolBudget.*`), read once per call. Absent or
   * undefined means no limit. The time limit stops the call when it is reached
   * (its signal aborts); token and cost limits are known only from the result,
   * so a breach of those is reported on it.
   */
  toolBudget?: (() => ToolBudget | undefined) | undefined;
  /** The cap on calls of one batch in flight at once, read once per batch (`maxParallelToolCalls`). Absent: the default of 8. */
  maxParallel?: (() => number) | undefined;
  /**
   * The directory the tools resolve relative paths against. Lets a write with a
   * relative path run beside one with an absolute path to another file; without
   * it such a pair runs one after the other.
   */
  workingDirectory?: string | undefined;
};

const OUTPUT_CUT_GUIDANCE = 'Ask for a narrower part (a smaller path, range, query or page), or use the tool option that pages or limits its output.';

/** A caller's own `max_tokens` (top level or under `output`) wins over the default ceiling, as it does in the tools that honour it. */
function explicitOutputCeiling(args: Record<string, unknown>): number | undefined {
  const nested = args['output'];
  const candidates = [args['max_tokens'], nested && typeof nested === 'object' ? (nested as Record<string, unknown>)['max_tokens'] : undefined];
  for (const value of candidates) if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return undefined;
}

/** Limits for one tool call; a field that is absent is unlimited. */
export type ToolBudget = { readonly maxMs?: number | undefined; readonly maxTokens?: number | undefined; readonly maxCostUsd?: number | undefined };

/** The budget the configuration asks for, or undefined while enforcement is off or every limit is 0 (unlimited). */
export function toolBudgetFromConfig(configManager: Pick<ConfigManager, 'get'> | undefined): ToolBudget | undefined {
  if (!configManager || configManager.get('runtime.toolBudget.enforced') !== true) return undefined;
  const maxMs = configManager.get('runtime.toolBudget.maxMs');
  const maxTokens = configManager.get('runtime.toolBudget.maxTokens');
  const maxCostUsd = configManager.get('runtime.toolBudget.maxCostUsd');
  const budget: { maxMs?: number; maxTokens?: number; maxCostUsd?: number } = {};
  if (maxMs > 0) budget.maxMs = maxMs;
  if (maxTokens > 0) budget.maxTokens = maxTokens;
  if (maxCostUsd > 0) budget.maxCostUsd = maxCostUsd;
  return Object.keys(budget).length > 0 ? budget : undefined;
}

/** The signal that stops a call at its time limit, or undefined when it has none. */
export function toolBudgetDeadline(budget: ToolBudget | undefined): AbortSignal | undefined {
  return budget?.maxMs === undefined ? undefined : AbortSignal.timeout(budget.maxMs);
}

/**
 * The result of a call its time limit stopped (it threw or failed once the
 * limit fired). Whatever the tool produced before it stopped is kept; it may
 * have done part of its work. A call that ignored the limit and finished its
 * action is not this: it succeeded, and `applyToolBudget` says it ran over.
 */
export function toolBudgetStoppedResult(callId: string, toolName: string, budget: ToolBudget, settled: ToolResult | null): ToolResult {
  return {
    callId,
    success: false,
    error: `Tool '${toolName}' was stopped at its time limit of ${budget.maxMs} ms (runtime.toolBudget.maxMs). Part of its action may have taken effect, so check before repeating it, or ask for a smaller piece of work.`,
    ...(settled?.output !== undefined ? { output: settled.output } : {}),
  };
}

/**
 * The first limit a finished call went over, as a sentence for the model, or
 * null. Token and cost limits apply only to tools that report `tokenCount` /
 * `costUsd` on their result.
 */
type ToolBudgetBreach =
  | { readonly kind: 'ms'; readonly limit: number; readonly used: number }
  | { readonly kind: 'tokens'; readonly limit: number; readonly used: number }
  | { readonly kind: 'cost'; readonly limit: number; readonly used: number };

/** The first limit a finished call went over, or null. */
function readBudgetBreach(budget: ToolBudget, elapsedMs: number, result: ToolResult): ToolBudgetBreach | null {
  const reported = result as ToolResult & { readonly tokenCount?: unknown; readonly costUsd?: unknown };
  if (budget.maxMs !== undefined && elapsedMs > budget.maxMs) return { kind: 'ms', limit: budget.maxMs, used: elapsedMs };
  if (budget.maxTokens !== undefined && typeof reported.tokenCount === 'number' && reported.tokenCount > budget.maxTokens) return { kind: 'tokens', limit: budget.maxTokens, used: reported.tokenCount };
  if (budget.maxCostUsd !== undefined && typeof reported.costUsd === 'number' && reported.costUsd > budget.maxCostUsd) return { kind: 'cost', limit: budget.maxCostUsd, used: reported.costUsd };
  return null;
}

function describeBudgetBreach(budget: ToolBudget, elapsedMs: number, result: ToolResult): string | null {
  const breach = readBudgetBreach(budget, elapsedMs, result);
  if (!breach) return null;
  if (breach.kind === 'ms') return `it ran ${Math.round(breach.used)} ms against a limit of ${breach.limit} ms (runtime.toolBudget.maxMs)`;
  if (breach.kind === 'tokens') return `it used ${breach.used} tokens against a limit of ${breach.limit} (runtime.toolBudget.maxTokens)`;
  return `it cost ${breach.used} USD against a limit of ${breach.limit} (runtime.toolBudget.maxCostUsd)`;
}

/**
 * Publishes the limit a call went over: BUDGET_EXCEEDED_MS with phase
 * `executing` when the time limit stopped it, or the event of the first limit
 * a finished call went over with phase `completed`. Sent before the call's own
 * TOOL_SUCCEEDED or TOOL_FAILED, which settles its state.
 */
function emitToolBudgetBreach(
  bus: RuntimeEventBus,
  ctx: ReturnType<EmitterContextFactory>,
  call: { readonly id: string; readonly name: string },
  turnId: string,
  budget: ToolBudget,
  elapsedMs: number,
  phase: 'executing' | 'completed',
  result: ToolResult,
): void {
  const base = { callId: call.id, turnId, tool: call.name, phase };
  if (phase === 'executing') {
    emitBudgetExceededMs(bus, ctx, { ...base, limitMs: budget.maxMs ?? 0, elapsedMs: Math.round(elapsedMs) });
    return;
  }
  const breach = readBudgetBreach(budget, elapsedMs, result);
  if (!breach) return;
  if (breach.kind === 'ms') emitBudgetExceededMs(bus, ctx, { ...base, limitMs: breach.limit, elapsedMs: Math.round(breach.used) });
  else if (breach.kind === 'tokens') emitBudgetExceededTokens(bus, ctx, { ...base, limitTokens: breach.limit, usedTokens: breach.used });
  else emitBudgetExceededCost(bus, ctx, { ...base, limitCostUsd: breach.limit, usedCostUsd: breach.used });
}

/**
 * A call that finished its action over its budget still succeeded: it keeps
 * `success` and its output, and the model is told which limit it went over so
 * it asks for smaller pieces next time. A call within budget, or one that
 * failed, is returned as is.
 */
export function applyToolBudget(budget: ToolBudget | undefined, toolName: string, elapsedMs: number, result: ToolResult): ToolResult {
  if (!budget || !result.success) return result;
  const breach = describeBudgetBreach(budget, elapsedMs, result);
  if (!breach) return result;
  const note = `[Over budget] Tool '${toolName}' finished, but ${breach}. Ask for smaller pieces of work so later calls stay within it.`;
  return { ...result, output: result.output ? `${result.output}\n\n${note}` : note };
}

/**
 * Tools that clip and page their own output; a second cut would drop lines
 * their continuation marker says were delivered, or cut `find`'s JSON mid-object.
 */
const SELF_PAGING_TOOLS: ReadonlySet<string> = new Set(['read', 'find']);

/** Keeps one tool result from putting its whole text into a conversation; used by every loop that appends tool results. */
export function capToolResultOutput(toolName: string, args: Record<string, unknown>, result: ToolResult): ToolResult {
  if (typeof result.output !== 'string' || SELF_PAGING_TOOLS.has(toolName)) return result;
  const capped = capToolText(result.output, explicitOutputCeiling(args) ?? DEFAULT_CEILING_TOKENS.read, OUTPUT_CUT_GUIDANCE);
  return capped === result.output ? result : { ...result, output: capped };
}

/** The human-readable per-call cancellation message the model sees. */
export const TOOL_CALL_CANCELLED_MESSAGE = 'cancelled by user';
export const TOOL_CALL_CANCELLED_AFTER_COMPLETION_MESSAGE = 'cancelled by user, but the call had already finished; its action may have taken effect, so check the result before repeating it';
/** A call the person stopped that had not finished: the turn went on at once, without waiting for the tool to let go. */
export const TOOL_CALL_CANCELLED_UNFINISHED_MESSAGE = 'cancelled by user; the turn went on without waiting for the tool to finish, so check whether its action took effect before repeating it';

/**
 * The call's own promise, or `stopped` as soon as the person stops this call: a tool that does not hear its stop (a
 * read blocked in the file system) does not hold the turn. Its signal is aborted already, so a process the product
 * started for it is ended by the tool; whatever it still does is abandoned, and its late answer or failure is dropped.
 */
type StopOutcome<T> = { readonly stopped: true } | { readonly stopped: false; readonly value: T };
async function untilStopped<T>(work: Promise<T>, stop: AbortSignal | undefined): Promise<StopOutcome<T>> {
  if (!stop) return { stopped: false, value: await work };
  return new Promise((resolve, reject) => {
    const onStop = () => {
      work.catch(() => { /* abandoned: the person stopped it and the turn went on */ });
      resolve({ stopped: true });
    };
    if (stop.aborted) { onStop(); return; }
    stop.addEventListener('abort', onStop, { once: true });
    work.then(
      (value) => { stop.removeEventListener('abort', onStop); resolve({ stopped: false, value }); },
      (error: unknown) => { stop.removeEventListener('abort', onStop); reject(error); },
    );
  });
}

/**
 * Normalize a settled (or thrown-through) result of a call whose per-call
 * signal was aborted into the structured cancelled shape: the model sees
 * "cancelled by user" with `cancelled: true`, keeping any partial output the
 * tool produced before it stopped. The tiny race where a tool completes
 * successfully in the same instant the user cancels still reports cancelled,
 * the user's decision is the truth the model should adapt to. The wording then
 * says the action may already have happened, so the model checks before it
 * repeats a write or a send.
 */
function toCancelledResult(callId: string, settled: ToolResult | null): ToolResult {
  return {
    callId,
    success: false,
    error: settled?.success === true ? TOOL_CALL_CANCELLED_AFTER_COMPLETION_MESSAGE : TOOL_CALL_CANCELLED_MESSAGE,
    cancelled: true,
    ...(settled?.output !== undefined ? { output: settled.output } : {}),
    ...(settled?.decision ? { decision: settled.decision } : {}),
  };
}

/** The file paths a write or edit call names, once each, in the order given; never file contents. */
function filePathsOf(args: Record<string, unknown>): string[] {
  const paths = extractPathArgs(args);
  const notebook = args['notebook_operations'];
  if (notebook && typeof notebook === 'object' && typeof (notebook as Record<string, unknown>)['path'] === 'string') {
    paths.push((notebook as Record<string, unknown>)['path'] as string);
  }
  return [...new Set(paths)];
}

/** A Pre hook's note rides with the call's result, where the model reads it (output on success, error otherwise). */
function withHookNote(result: ToolResult, note: string): ToolResult {
  const line = `[Note from the owner's Pre:tool hook] ${note}`;
  if (result.success) return { ...result, output: result.output ? `${result.output}\n\n${line}` : line };
  return { ...result, error: result.error ? `${result.error}\n\n${line}` : line };
}

/**
 * Fires an observing hook point (Post, Fail, file). The point's contract says whether
 * the call waits: a `non_blocking` point runs beside the turn, which the turn's hook
 * owner joins before the turn ends, so a slow hook no longer delays the next call.
 */
async function fireObservingHook(dispatcher: HookDispatcherLike, event: HookEvent): Promise<void> {
  const fired = dispatcher.fire(event).catch((error: unknown) => {
    logger.warn(`${event.path} hook error`, { error: summarizeError(error) });
  });
  if (hookPointBlocks(event.path)) await fired;
}

/** The lanes of the batch running for these deps, while one of its groups runs calls side by side. */
const ADMITTED_LANES = new WeakMap<ToolExecutionDeps, AdmittedLanes>();

/** The lane of a call as admitted: its final tool and arguments, after Pre hooks and revisions. */
function admittedLane(deps: ToolExecutionDeps, name: string, args: Record<string, unknown>): ToolCallLane {
  if (typeof deps.toolRegistry.list !== 'function') return { kind: 'alone', reason: 'the registry cannot list its tools' };
  const tool = deps.toolRegistry.list().find((candidate) => candidate.definition.name === name);
  return toolCallLane(tool?.definition, args, deps.workingDirectory, tool);
}

/** How each call of a batch may run beside the others, from the registry's declarations; every call runs alone when the registry cannot list them. */
function batchLanes(deps: ToolExecutionDeps, calls: readonly ToolCall[]): number[][] {
  if (calls.length < 2 || typeof deps.toolRegistry.list !== 'function') return calls.map((_, index) => [index]);
  const tools = new Map(deps.toolRegistry.list().map((tool) => [tool.definition.name, tool]));
  return planToolBatch(calls, (call) => call.argumentError !== undefined
    ? { kind: 'read', paths: [] }
    : toolCallLane(tools.get(call.name)?.definition, call.arguments, deps.workingDirectory, tools.get(call.name)));
}

/**
 * The one tool-batch executor. Independent calls of one response run side by
 * side (tool-batch.ts decides which, from declarations), each through its own
 * admission, hooks and execution; at most `maxParallel` are in flight. Results
 * come back in the model's order, one per call. A call that fails is a failed
 * result and never fails its siblings. A throw (the turn was cancelled, or an
 * admission owner refused to go on) stops new calls from starting, lets the
 * running ones finish so their receipts reach `onToolSettled`, then rethrows.
 */
export async function executeToolCalls(
  deps: ToolExecutionDeps,
  turnId: string,
  calls: ToolCall[],
): Promise<ToolResult[]> {
  const slots: (ToolResult | undefined)[] = new Array<ToolResult | undefined>(calls.length);
  const runOne = async (index: number): Promise<void> => {
    const call = calls[index]!;
    await deps.permissionManager.prepareAutonomousOwner?.(deps.turnSignal);
    deps.turnSignal?.throwIfAborted();
    deps.assertCurrent?.();
    const inheritedMode = currentExecutionMode();
    const selection = deps.permissionManager.captureExecutionMode?.();
    const mode = selection?.mode ?? deps.permissionManager.getMode?.() ?? inheritedMode ?? 'ask-me';
    const [result] = await withExecutionMode(mode, () => executeToolCallsInMode(deps, turnId, [call]), selection?.assertCurrent);
    slots[index] = result;
  };
  const limit = deps.maxParallel?.() ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS;
  const groups = batchLanes(deps, calls);
  // A group that runs side by side re-checks each call's lane once it is admitted (hooks and revisions may move it).
  const admitted = groups.some((group) => group.length > 1) ? new AdmittedLanes() : undefined;
  if (admitted) ADMITTED_LANES.set(deps, admitted);
  try {
    for (const group of groups) {
      if (group.length === 1) await runOne(group[0]!);
      else await runBounded(group, limit, undefined, (index) => runOne(index));
    }
  } finally {
    if (admitted && ADMITTED_LANES.get(deps) === admitted) ADMITTED_LANES.delete(deps);
  }
  return slots.filter((result): result is ToolResult => result !== undefined);
}

async function executeToolCallsInMode(
  deps: ToolExecutionDeps,
  turnId: string,
  calls: ToolCall[],
): Promise<ToolResult[]> {
  const results: ToolResult[] = [];
  const turnSignal = deps.turnSignal;
  const callerCurrent = deps.assertCurrent;
  const assertTurnActive = () => { turnSignal?.throwIfAborted(); callerCurrent?.(); };

  for (const originalCall of calls) {
    assertTurnActive();
    let call = { id: originalCall.id, name: originalCall.name, arguments: originalCall.arguments };
    let prepared: PreparedToolCall | undefined;
    let admission: AutonomousPermissionAdmission | undefined;
    let inputProjection: ProjectedToolCall | undefined;
    let choiceProjection: AutonomousChoiceProjection | undefined;
    let settledResult: ToolResult | undefined;
    let resultPolicy = decisionModelPolicyState();
    const appendResult = (result: ToolResult) => {
      const recorded = { ...result, ...(resultPolicy.operation === 'no-decision-model' ? { decisionPolicy: resultPolicy } : {}) };
      settledResult = { ...recorded }; results.push(recorded);
    };
    // A restricted workspace refused the call: nothing ran. The model is answered
    // with that as the call's result and the turn goes on; a person reads one row.
    const answerRestricted = (error: WorkspaceRestrictedError) => {
      const result: ToolResult = {
        callId: call.id, success: false, error: error.message, ownerLine: error.ownerLine,
        decision: { state: 'refused', decidedBy: 'rule', reason: error.message, limit: 'workspace trust', standing: true,
          next: ['Read, search and explain instead; ask the owner to trust this folder if a change is needed.'] },
      };
      if (deps.runtimeBus) emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
        callId: call.id, turnId, tool: call.name, error: redactDiagnosticText(result.ownerLine ?? error.message),
        durationMs: 0, result: redactedToolResultSummary(result),
      });
      appendResult(result);
    };
    // The provider could not read this call's arguments: answer it with that, never run it on empty ones.
    if (originalCall.argumentError !== undefined) {
      const result: ToolResult = { callId: call.id, success: false, error: originalCall.argumentError };
      if (deps.runtimeBus) emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
        callId: call.id, turnId, tool: call.name, error: redactDiagnosticText(originalCall.argumentError),
        durationMs: 0, result: redactedToolResultSummary(result),
      });
      appendResult(result);
      continue;
    }
    // A tool the request listed in one line and that is not loaded: not run; its full
    // definition is the answer (refused, with the next step) and it is sent in full from now on.
    const deferred = typeof deps.toolRegistry.deferredCallRefusal === 'function' ? deps.toolRegistry.deferredCallRefusal(call.id, call.name, call.arguments) : undefined;
    if (deferred) {
      // Held only to load its parameters (`heldToLoad`): nothing failed, so a person reads that its details were
      // loaded and no failure is counted; the model still reads why it did not run, and sends the call again.
      const loaded = deferred.heldToLoad === true;
      if (deps.runtimeBus && loaded) {
        emitToolSucceeded(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id, turnId, tool: call.name, durationMs: 0, result: redactedToolResultSummary(deferred),
        });
      } else if (deps.runtimeBus) {
        emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id, turnId, tool: call.name, error: redactDiagnosticText(deferred.error ?? ''),
          durationMs: 0, result: redactedToolResultSummary(deferred),
        });
      }
      appendResult(loaded ? { ...deferred, ownerLine: deferred.ownerLine ?? `Loaded the details of ${call.name}; nothing ran yet, the next call runs it.` } : deferred);
      continue;
    }
    // The owner's Pre:tool hooks run before admission, on the call the model made, in every
    // permission mode (yolo included): a deny refuses it with no gate work and no owner prompt;
    // an ask puts it to the owner through the gate; a rewrite is what the gate admits and what
    // runs; a note reaches the model with this call's result. A hook that fails refuses the call
    // (the point's contract is fail-closed; the dispatcher applies it).
    let hookNote: string | undefined;
    let ownerAsk: string | undefined;
    if (deps.hookDispatcher) {
      const hookStartedAt = Date.now();
      let refusal: string | undefined;
      // The call's effect as the gate classes it, so a hook bound to an effect (`effect:execute`) fires for every tool that causes it.
      const preEffects = [gateCategory(deps.permissionManager, call.name, call.arguments, deps.toolRegistry)];
      try {
        const preResult = await deps.hookDispatcher.fire({
          path: `Pre:tool:${call.name}`,
          phase: 'Pre',
          category: 'tool',
          specific: call.name,
          sessionId: deps.sessionId,
          timestamp: Date.now(),
          effects: preEffects,
          payload: { callId: call.id, tool: call.name, args: call.arguments, effects: preEffects },
        });
        assertTurnActive();
        if (preResult.decision === 'deny' || !preResult.ok) {
          refusal = preResult.reason ?? preResult.error ?? `Tool '${call.name}' was refused by its Pre hook.`;
        } else {
          if (preResult.updatedInput) call = { ...call, arguments: preResult.updatedInput };
          if (preResult.additionalContext) hookNote = preResult.additionalContext;
          if (preResult.decision === 'ask') ownerAsk = `Your Pre:tool:${call.name} hook asks you about this call${preResult.reason ? `: ${preResult.reason}` : '.'}`;
        }
      } catch (hookErr) {
        // Cancellation is not a hook failure; it ends the turn.
        assertTurnActive();
        const hookMessage = summarizeError(hookErr);
        logger.error('Orchestrator: Pre hook error', { tool: call.name, error: hookMessage });
        refusal = `Tool '${call.name}' was not run because its Pre hook failed (${hookMessage}). Fix or remove the hook, then retry.`;
      }
      if (refusal !== undefined) {
        const deniedResult: ToolResult = {
          callId: call.id,
          success: false,
          error: refusal,
          decision: { state: 'refused', decidedBy: 'rule', reason: refusal, limit: `Pre:tool:${call.name} hook`,
            next: ['Do something else, or ask the owner to change the hook.'] },
        };
        if (deps.runtimeBus) {
          // Observers see the call arrive before they see it refused.
          emitToolReceived(deps.runtimeBus, deps.emitterContext(turnId), { callId: call.id, turnId, tool: call.name, args: call.arguments });
          emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
            callId: call.id, turnId, tool: call.name, error: redactDiagnosticText(refusal),
            durationMs: Date.now() - hookStartedAt, result: redactedToolResultSummary(redactedErrorResult(deniedResult)),
          });
        }
        appendResult(deniedResult);
        continue;
      }
    }
    // Production managers/registries use the migrated path. The boolean seam is
    // retained only for pre-existing duck-typed test/embedding implementations.
    const manager = deps.permissionManager;
    const owner = typeof manager.admitAutonomous === 'function' && typeof manager.autonomousPreparation === 'function'
      && typeof deps.toolRegistry.prepareCall === 'function'
      ? { admit: manager.admitAutonomous.bind(manager), preparation: manager.autonomousPreparation.bind(manager) }
      : undefined;
    const autonomous = owner !== undefined;
    const sourceId = autonomous ? autonomousInvocationSource(deps.permissionManager, deps.sessionId, turnId, call.id) : '';
    const sourceOf = deps.autonomousSource;
    if (autonomous && !sourceOf) throw new Error('Autonomous execution requires the host source goal and criteria');
    const earlyCallSignal = autonomous ? deps.toolCallSignals?.open(call.id) : undefined;
    const admissionSignal = turnSignal && earlyCallSignal ? AbortSignal.any([turnSignal, earlyCallSignal]) : turnSignal ?? earlyCallSignal;
    try {
      if (autonomous) {
        await deps.permissionManager.prepareAutonomousOwner?.(admissionSignal);
        assertTurnActive();
        admissionSignal?.throwIfAborted();
        const originalPreparation = owner.preparation(sourceId, sourceOf!, admissionSignal, deps.autonomousPort);
        try {
          if (typeof deps.toolRegistry.projectCall === 'function') {
            inputProjection = await deps.toolRegistry.projectCall(call.id, call.name, call.arguments,
              { signal: admissionSignal, assertCurrent: () => { assertTurnActive(); originalPreparation.assertCurrent(); } });
            call = { id: inputProjection.callId, name: inputProjection.name, arguments: inputProjection.args };
          }
          if (!isYoloExecution() && !isClassicOperation() && deps.permissionManager.projectAutonomousChoices && deps.permissionManager.releaseAutonomousChoices) {
            choiceProjection = await deps.permissionManager.projectAutonomousChoices(sourceId, call.id, sourceOf!, deps.toolRegistry, admissionSignal);
          }
          originalPreparation.assertCurrent();
          const preparation = choiceProjection
            ? owner.preparation(sourceId, sourceOf!, admissionSignal, deps.autonomousPort, choiceProjection)
            : originalPreparation;
          prepared = await deps.toolRegistry.prepareCall(call.id, call.name, call.arguments, { signal: admissionSignal,
            port: preparation.port, assertCurrent: () => { assertTurnActive(); preparation.assertCurrent(); } });
          preparation.assertCurrent();
        } catch (error) {
          // A hallucinated tool or arguments that do not match the tool's schema remain a
          // failed call: the model is told what to fix and sends it again, and repeated
          // failures still reach the turn loop's stop rules. Nothing ran.
          // Authority, privacy and judgment failures are not converted.
          if (error instanceof WorkspaceRestrictedError) { assertTurnActive(); answerRestricted(error); continue; }
          if (!(error instanceof UnknownPreparedToolError) && !(error instanceof ToolInputError)) throw error;
          originalPreparation.assertCurrent();
          const result: ToolResult = { callId: call.id, success: false, error: error.message,
            ...(error instanceof ToolInputError ? { malformed: true, ownerLine: error.ownerLine } : {}) };
          if (deps.runtimeBus) emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
            callId: call.id, turnId, tool: call.name, error: redactDiagnosticText(error instanceof ToolInputError ? error.ownerLine : error.message),
            durationMs: 0, result: redactedToolResultSummary(result),
          });
          appendResult(result);
          continue;
        }
        call = { id: prepared.callId, name: prepared.name, arguments: prepared.args };
      } else if (typeof deps.toolRegistry.projectCall === 'function' && deps.toolRegistry.has(call.name)) {
        inputProjection = await deps.toolRegistry.projectCall(call.id, call.name, call.arguments, { signal: admissionSignal, assertCurrent: assertTurnActive });
        call = { id: inputProjection.callId, name: inputProjection.name, arguments: inputProjection.args };
      }
      if (deps.runtimeBus) {
        emitToolReceived(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id,
          turnId,
          tool: call.name,
          args: call.arguments,
        });
      }
      // What the tool knows refuses the call before anyone decides it (its inputs, its preview: a described time with
      // no decision model, a target that is not there): answered now, so nobody is asked about a call that would fail.
      const knownRefusal = typeof deps.toolRegistry.refusalBeforeGate === 'function'
        ? await deps.toolRegistry.refusalBeforeGate(call.name, call.arguments, admissionSignal) : undefined;
      assertTurnActive();
      if (knownRefusal !== undefined) {
        const refusedResult: ToolResult = { callId: call.id, success: false, error: knownRefusal };
        appendResult(refusedResult);
        if (deps.runtimeBus) {
          emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
            callId: call.id, turnId, tool: call.name, error: redactDiagnosticText(knownRefusal),
            durationMs: 0, result: redactedToolResultSummary(redactedErrorResult(refusedResult)),
          });
        }
        continue;
      }

      // The gate's own pair of events: requested before any owner prompt, decided once it settles.
      const requestedCategory = gateCategory(deps.permissionManager, call.name, call.arguments, deps.toolRegistry);
      if (deps.runtimeBus) {
        emitGateRequested(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id, tool: call.name, args: call.arguments, category: requestedCategory,
        });
      }
      let checkResult: import('../permissions/types.js').PermissionCheckResult;
      try {
        // Event observers and every awaited admission boundary can cancel the turn.
        assertTurnActive();
        if (prepared && owner) {
          const consumedRevisions: string[] = [];
          let permittedRevisionIds: readonly string[] | undefined;
          while (true) {
            const currentPrepared = prepared;
            admission = await owner.admit(sourceId, currentPrepared.name, currentPrepared.args, { sourceOf: sourceOf!, decoratePort: deps.autonomousPort, signal: admissionSignal, hookOwner: deps.hookOwner, sessionId: deps.sessionId, ...(ownerAsk !== undefined ? { ownerAsk } : {}), consumedRevisions, ...(permittedRevisionIds ? { permittedRevisionIds } : {}), ...(choiceProjection ? { choiceProjection } : {}), schemaRevision: currentPrepared.schemaRevision, preparationDecisionIds: currentPrepared.judgmentDecisionIds, preparedCall: { registry: deps.toolRegistry, call: currentPrepared }, assertPrepared: () => deps.toolRegistry.assertPrepared(currentPrepared) });
            assertTurnActive();
            permittedRevisionIds ??= admission.revisionIds;
            checkResult = admission.result;
            if (!admission.revision) break;
            const revision = admission.revision;
            if (consumedRevisions.includes(revision.ref.id)) throw new Error('Autonomous revision was already consumed');
            consumedRevisions.push(revision.ref.id);
            const preparation = owner.preparation(sourceId, sourceOf!, admissionSignal, deps.autonomousPort, choiceProjection);
            prepared = await deps.toolRegistry.prepareCall(call.id, revision.toolName, revision.args, { signal: admissionSignal, port: preparation.port, assertCurrent: () => { assertTurnActive(); preparation.assertCurrent(); } });
            preparation.assertCurrent();
            call = { id: prepared.callId, name: prepared.name, arguments: prepared.args };
          }
        } else {
          checkResult = await resolvePermissionCheck(deps.permissionManager, call.name, call.arguments, turnSignal, deps.hookOwner,
            typeof deps.toolRegistry.definitionOf === 'function' ? deps.toolRegistry.definitionOf(call.name) : undefined, ownerAsk);
        }
      } catch (error) {
        // A requested call whose admission threw still gets its decision event, so no reader
        // (the gate latency figure, forensics, telemetry spans) is left with an open request.
        const restricted = error instanceof WorkspaceRestrictedError ? error : undefined;
        if (deps.runtimeBus) {
          emitGateDecision(deps.runtimeBus, deps.emitterContext(turnId), {
            callId: call.id, tool: call.name, category: requestedCategory, approved: false,
            source: restricted ? 'workspace_trust' : 'admission_failed',
            summary: restricted ? restricted.message : `Admission did not finish: ${summarizeError(error)}`,
          });
        }
        // A restricted workspace is a refusal the model can act on: it is answered, and the turn goes on.
        if (restricted) { assertTurnActive(); answerRestricted(restricted); continue; }
        throw error;
      }
      if (deps.runtimeBus) {
        // Why, for a decision Jev made and for a refusal the gate explained (headless PERMISSION_DECIDED reads it).
        const gateDecision = toolDecisionOf(checkResult, call.name);
        const explained = gateDecision.decidedBy === 'jev' || (!checkResult.approved && (checkResult.detail !== undefined || checkResult.userReason !== undefined));
        emitGateDecision(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id, tool: call.name, category: checkResult.category ?? requestedCategory,
          approved: checkResult.approved, source: checkResult.sourceLayer, sourceLayer: checkResult.sourceLayer,
          persisted: checkResult.persisted, reasonCode: checkResult.reasonCode,
          classification: checkResult.analysis.classification, riskLevel: checkResult.analysis.riskLevel, summary: checkResult.analysis.summary,
          ...(explained ? { reason: checkResult.approved ? checkResult.detail ?? gateDecision.reason : gateDecision.reason } : {}),
        });
      }
      assertTurnActive();
      if (checkResult.decisionPolicy) resultPolicy = checkResult.decisionPolicy;
      const approved = checkResult.approved;
      if (deps.runtimeBus) {
        emitToolPermissioned(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id,
          turnId,
          tool: call.name,
          approved,
          ...(checkResult.autonomousDecision ? { autonomousDecision: checkResult.autonomousDecision } : {}),
        });
      }
      assertTurnActive();
      if (!approved) {
        // Call-scoped refusal: the asking agent gets the decision (state, who decided, why,
        // what next, and Jev's decision log id when Jev decided) on the failed result and can
        // continue honestly. Plan-mode refusals carry plan-steering text.
        const denialSource = { reasonCode: checkResult.reasonCode, sourceLayer: checkResult.sourceLayer, userReason: checkResult.userReason, detail: checkResult.detail, decision: checkResult.decision };
        // A capability_run call is named to the model by the capability it runs, never by the tool (denial.ts).
        const err = new PermissionError(buildDenialErrorMessage(call.name, denialSource, call.arguments));
        const deniedResult: ToolResult = {
          callId: call.id,
          success: false,
          error: err.message,
          decision: toolDecisionOf({ ...denialSource, approved: false,
            ...(checkResult.autonomousDecision ? { autonomousDecision: checkResult.autonomousDecision } : {}) }, call.name, call.arguments),
        };
        appendResult(deniedResult);
        if (deps.runtimeBus) {
          emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
            callId: call.id,
            turnId,
            tool: call.name,
            error: redactDiagnosticText(err.message),
            durationMs: 0,
            result: redactedToolResultSummary(redactedErrorResult(deniedResult)),
          });
        }
        continue;
      }

      const startedAt = Date.now();
      if (deps.runtimeBus) {
        emitToolExecuting(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id,
          turnId,
          tool: call.name,
          startedAt,
        });
      }

      // No new call may acquire a fresh, un-aborted execution signal after a cancel.
      assertTurnActive();
      let result: ToolResult;
      const budget = deps.toolBudget?.();
      const executeStartedAt = performance.now();
      const perCallSignal = earlyCallSignal ?? deps.toolCallSignals?.open(call.id);
      const deadline = toolBudgetDeadline(budget);
      const callSignals = [turnSignal, perCallSignal, deadline].filter((signal): signal is AbortSignal => signal !== undefined);
      const callSignal = callSignals.length > 1 ? AbortSignal.any(callSignals) : callSignals[0];
      // The time limit, not the person or the turn, stopped this call.
      const stoppedByBudget = () => deadline?.aborted === true && turnSignal?.aborted !== true && perCallSignal?.aborted !== true;
      // Which budget event this call publishes, if any: `executing` when its time limit stopped it.
      let budgetOutcome: { readonly phase: 'executing' | 'completed'; readonly elapsedMs: number; readonly result: ToolResult } | undefined;
      try {
        assertTurnActive();
        callSignal?.throwIfAborted();
        // Open a cost-attribution origin scope around the tool body: any LLM usage
        // a tool drives synchronously (e.g. an MCP tool's model call) is attributed
        // to this tool/MCP server rather than the agent's own reasoning.
        // The gate's decision rides with the call's body, so an owner that
        // applies its own rule (a settings write) knows who settled the call.
        const admittedDecision = toolDecisionOf({
          reasonCode: checkResult.reasonCode, sourceLayer: checkResult.sourceLayer, userReason: checkResult.userReason,
          detail: checkResult.detail, decision: checkResult.decision, approved: true,
        }, call.name);
        // In a group that runs side by side, the call waits for any running call its admitted lane conflicts with.
        const lanes = ADMITTED_LANES.get(deps);
        const leaveLane = lanes ? await lanes.enter(admittedLane(deps, prepared?.name ?? call.name, prepared?.args ?? checkResult.modifiedArgs ?? call.arguments)) : undefined;
        let outcome: StopOutcome<ToolResult>;
        try {
        // The person's stop of this call ends the wait at once (untilStopped); the time limit and the turn's cancel do not.
        // The owner in person said yes to exactly this call, as their card showed it (their prompt's answer, the arguments
        // unchanged): a one-call grant, read by the daemon for this call's own nested methods (gate/admitted-decision.ts).
        const ownersOneCallYes = checkResult.approved && checkResult.sourceLayer === 'user_prompt' && checkResult.modifiedArgs === undefined;
        outcome = await untilStopped(withAdmittedToolDecision(admittedDecision, () => withExternalOperationSource(sourceOf && autonomous ? {
          sourceOf, signal: callSignal, assertCurrent: () => { assertTurnActive(); callSignal?.throwIfAborted(); },
          inputFacts: [prepared?.args ?? call.arguments],
        } : undefined, () => withCostOriginAsync(
          { tool: call.name, callId: call.id, mcpServer: mcpServerOfToolName(call.name) },
          () => {
            const shared = { callId: call.id, ...(deps.onProgress ? { onProgress: deps.onProgress } : {}) };
            const executeOptions = callerCurrent ? { signal: callSignal, assertCurrent: assertTurnActive, ...shared }
              : callSignal ? { signal: callSignal, ...shared } : shared;
            if (!prepared || !admission) return deps.toolRegistry.execute(call.id, call.name,
              checkResult.modifiedArgs ?? call.arguments, executeOptions);
            // Older embedding managers own a callback-only admission contract.
            // Permit it only on authenticated non-adopted registrations; it
            // mints no strict-body proof. Any genuine brand (even stale) keeps
            // exact registry/call validation rather than downgrading to legacy.
            const preparedAdmission = isAuthenticAutonomousAdmission(admission)
              || deps.toolRegistry.readPreparedOwnedAdmissionEvidence(prepared) !== undefined
              ? admission : admission.claim;
            return deps.toolRegistry.executePrepared(prepared, preparedAdmission, executeOptions);
          },
        )), ownersOneCallYes), perCallSignal);
        } finally {
          leaveLane?.();
        }
        // Stopped by the person before the tool let go: reported as stopped, and the turn goes on now.
        result = outcome.stopped ? { callId: call.id, success: false, error: TOOL_CALL_CANCELLED_UNFINISHED_MESSAGE, cancelled: true } : outcome.value;
        if (!outcome.stopped && stoppedByBudget()) {
          // A call that ignored its time limit and finished its action succeeded; only a failed one was stopped.
          const elapsedMs = Math.max(performance.now() - executeStartedAt, (budget!.maxMs ?? 0) + 1);
          budgetOutcome = { phase: result.success ? 'completed' : 'executing', elapsedMs, result };
          result = result.success
            ? applyToolBudget(budget, call.name, elapsedMs, result)
            : toolBudgetStoppedResult(call.id, call.name, budget!, result);
        } else if (!outcome.stopped && callSignal?.aborted) {
          // The user cancelled THIS call mid-flight: the model sees a structured
          // cancelled result and the turn continues.
          result = toCancelledResult(call.id, result);
        } else if (!outcome.stopped && budget && result.success) {
          const elapsedMs = performance.now() - executeStartedAt;
          budgetOutcome = { phase: 'completed', elapsedMs, result };
          result = applyToolBudget(budget, call.name, elapsedMs, result);
        }
      } catch (err) {
        assertDecisionAvailable(err);
        const stopped = stoppedByBudget() ? toolBudgetStoppedResult(call.id, call.name, budget!, null) : undefined;
        if (stopped) budgetOutcome = { phase: 'executing', elapsedMs: performance.now() - executeStartedAt, result: stopped };
        const message = stopped ? stopped.error!
          : callSignal?.aborted
          ? TOOL_CALL_CANCELLED_MESSAGE
          : err instanceof ToolInputProjectionError
            ? describeToolInputProjectionProblem(err.problem, err.detail)
            : err instanceof ToolError
              ? err.message
              : err instanceof Error
                ? err.message
                : summarizeError(err);
        result = stopped ?? (callSignal?.aborted
          ? toCancelledResult(call.id, null)
          : {
            callId: call.id,
            success: false,
            error: message,
            // Restricted while it waited to run: the person reads the plain row, the model the message.
            ...(err instanceof WorkspaceRestrictedError ? { ownerLine: err.ownerLine } : {}),
          });
      } finally {
        if (!earlyCallSignal) deps.toolCallSignals?.close(call.id);
      }
      if (budget && budgetOutcome && deps.runtimeBus) {
        emitToolBudgetBreach(deps.runtimeBus, deps.emitterContext(turnId), call, turnId, budget, budgetOutcome.elapsedMs, budgetOutcome.phase, budgetOutcome.result);
      }

      // A plain allow by code or rule is not reported; one Jev or the owner made is (with Jev's decision log id).
      // A refusal the tool itself returned is the call's decision and is kept.
      const decided = checkResult.decision;
      if (decided && (decided.state !== 'allowed' || decided.decidedBy === 'owner') && result.decision?.state !== 'refused') result = { ...result, decision: decided };
      // The body returned, so this result is the call's receipt whatever a cancel
      // says now: it is appended (and settled, below) even when the turn was
      // cancelled meanwhile, so the transcript says the call ran and the model
      // does not repeat it. A cancelled turn skips only the observers (hooks and
      // events); a caller that is no longer current (revoked) still stops here.
      callerCurrent?.();
      const observe = turnSignal?.aborted !== true;
      const executedArgs = prepared?.args ?? checkResult.modifiedArgs ?? call.arguments;
      const executedEffects = [checkResult.category ?? requestedCategory];
      if (observe && deps.hookDispatcher) {
        if (result.success === true) {
          try {
            const postHookResult = await deps.hookDispatcher.fire({
              path: `Post:tool:${call.name}`,
              phase: 'Post',
              category: 'tool',
              specific: call.name,
              sessionId: deps.sessionId,
              timestamp: Date.now(),
              effects: executedEffects,
              payload: {
                callId: call.id,
                tool: call.name,
                args: executedArgs,
                result,
                success: result.success,
                effects: executedEffects,
              },
            });
            result = applyPostToolHookResult(call.name, result, postHookResult);
          } catch (err) {
            logger.warn(`Post:tool:${call.name} hook error`, { error: summarizeError(err) });
          }
        } else {
          await fireObservingHook(deps.hookDispatcher, {
            path: `Fail:tool:${call.name}`,
            phase: 'Fail',
            category: 'tool',
            specific: call.name,
            sessionId: deps.sessionId,
            timestamp: Date.now(),
            effects: executedEffects,
            payload: {
              callId: call.id,
              tool: call.name,
              args: executedArgs,
              result,
              success: false,
              error: result.error ?? 'unknown tool failure',
              effects: executedEffects,
            },
          });
        }
      }

      callerCurrent?.();
      if (observe && deps.runtimeBus) {
        if (result.success) {
          emitToolSucceeded(deps.runtimeBus, deps.emitterContext(turnId), {
            callId: call.id,
            turnId,
            tool: call.name,
            durationMs: Date.now() - startedAt,
            result: redactedToolResultSummary(result),
          });
        } else {
          emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
            callId: call.id,
            turnId,
            tool: call.name,
            error: redactDiagnosticText(result.error ?? 'unknown tool failure'),
            durationMs: Date.now() - startedAt,
            result: redactedToolResultSummary(result),
          });
        }
      }

      callerCurrent?.();
      if (observe && deps.hookDispatcher && (call.name === 'write' || call.name === 'edit')) {
        // The paths the call wrote (or tried to), never their contents: `files[].path` of a write,
        // `edits[].path` and a notebook operation's `path` of an edit, as the arguments that ran name them.
        const ran = prepared?.args ?? checkResult.modifiedArgs ?? call.arguments;
        const paths = filePathsOf(ran);
        const phase = result.success ? 'Post' : 'Fail';
        await fireObservingHook(deps.hookDispatcher, {
          path: `${phase}:file:${call.name}` as HookEventPath,
          phase,
          category: 'file',
          specific: call.name,
          sessionId: deps.sessionId,
          timestamp: Date.now(),
          payload: { tool: call.name, path: paths[0] ?? '', paths, callId: call.id, ...(result.success ? {} : { error: result.error }) },
        });
        // A revocation during dispatch stops here; a cancel is checked before the next call.
        callerCurrent?.();
      }

      result = capToolResultOutput(call.name, call.arguments, result);
      if (hookNote) result = withHookNote(result, hookNote);

      if (deps.onToolExecuted) {
        // Fire-and-forget: the scheduler only records a debounce timer; it must never block the
        // tool-result path. Args are the ones actually executed (post-permission modification).
        try {
          withExternalOperationSource(sourceOf && autonomous ? {
            sourceOf, signal: callSignal, assertCurrent: () => { assertTurnActive(); callSignal?.throwIfAborted(); },
            inputFacts: [prepared?.args ?? checkResult.modifiedArgs ?? call.arguments],
          } : undefined, () => deps.onToolExecuted!(call.name, checkResult.modifiedArgs ?? call.arguments, result.success === true));
        } catch (err) {
          logger.warn('onToolExecuted hook error', { tool: call.name, error: summarizeError(err) });
        }
      }

      callerCurrent?.();
      appendResult(result);
    } catch (error) {
      if (earlyCallSignal?.aborted && !turnSignal?.aborted) {
        // Cancelled during admission, before the tool body ran: observers saw
        // the call received, so they must also see it end.
        appendResult(toCancelledResult(call.id, admission?.result.decision
          ? { callId: call.id, success: false, decision: admission.result.decision } : null));
        if (deps.runtimeBus) emitToolCancelled(deps.runtimeBus, deps.emitterContext(turnId), {
          callId: call.id, turnId, tool: call.name, reason: TOOL_CALL_CANCELLED_MESSAGE,
        });
      } else throw error;
    } finally {
      if (earlyCallSignal) deps.toolCallSignals?.close(call.id);
      if (autonomous) deps.permissionManager.retireAutonomousSource?.(sourceId);
      const choicesToRelease = choiceProjection;
      const inputToRelease = inputProjection;
      const cleanup = await Promise.allSettled([
        ...(choicesToRelease ? [Promise.resolve().then(() => deps.permissionManager.releaseAutonomousChoices!(choicesToRelease))] : []),
        ...(inputToRelease ? [Promise.resolve().then(() => deps.toolRegistry.releaseProjected(inputToRelease))] : []),
      ]);
      if (cleanup.some(result => result.status === 'rejected')) throw new Error('Tool input projection cleanup failed');
      // Retention observes the same publication fence as the ordinary result:
      // never leak a call's output through recovery after revocation. A cancel
      // does not withhold it: a call whose body returned is settled as it ran.
      callerCurrent?.();
      if (settledResult) deps.onToolSettled?.(settledResult);
    }
  }

  assertTurnActive();
  return results;
}

export type ReconciliationDeps = {
  conversation: Pick<ConversationManager, 'addToolResults' | 'addNotice' | 'hostInstructions'>;
  runtimeBus: RuntimeEventBus | null;
  emitterContext: EmitterContextFactory;
  isReconciliationEnabled: () => boolean;
  currentSubmissionKey: string | null;
  pendingToolCalls: ToolCall[];
  setPendingToolCalls: (calls: ToolCall[]) => void;
  /** True when the owner cancelled the turn: its unfinished calls end cancelled, not failed. */
  turnCancelled?: boolean | undefined;
};

export function reconcileUnresolvedToolCalls(
  deps: ReconciliationDeps,
  resolvedResults: ToolResult[],
  reason: ReconciliationReason,
): void {
  const pending = deps.pendingToolCalls;
  if (pending.length === 0) return;

  const unresolved = detectUnresolvedToolCalls(pending, resolvedResults);
  if (unresolved.length === 0) {
    deps.setPendingToolCalls([]);
    return;
  }

  if (!deps.isReconciliationEnabled()) {
    logger.warn(
      'Orchestrator: unresolved tool calls detected but reconciliation is disabled. ' +
      'Enable the tool-result-reconciliation flag to suppress this.',
      { count: unresolved.length, callIds: unresolved.map((c) => c.id), reason },
    );
    deps.setPendingToolCalls([]);
    return;
  }

  const syntheticResults = unresolved.map((call) => buildSyntheticResult(call, reason));
  deps.conversation.addToolResults(syntheticResults);

  const turnId = deps.currentSubmissionKey ?? `reconciled:${Date.now()}`;

  for (const sr of syntheticResults) {
    if (deps.runtimeBus && deps.turnCancelled) {
      // The owner's cancel stopped these calls: observers see them cancelled, whatever moment the cancel caught them in.
      emitToolCancelled(deps.runtimeBus, deps.emitterContext(turnId), {
        callId: sr.callId,
        turnId,
        tool: unresolved.find((call) => call.id === sr.callId)?.name ?? 'unknown',
        reason: TOOL_CALL_CANCELLED_MESSAGE,
      });
    } else if (deps.runtimeBus) {
      emitToolFailed(deps.runtimeBus, deps.emitterContext(turnId), {
        callId: sr.callId,
        turnId,
        tool: unresolved.find((call) => call.id === sr.callId)?.name ?? 'unknown',
        error: redactDiagnosticText(sr.error ?? 'synthetic tool reconciliation failure'),
        durationMs: 0,
        result: redactedToolResultSummary(sr),
      });
    }
  }

  const reconciliation = describeReconciledCalls(unresolved);
  deps.conversation.addNotice(reconciliation, { level: 'warning' });
  // Reconciliation can close a turn, so this rides the next request whichever turn makes it.
  deps.conversation.hostInstructions.set('replay', reconciliation, { once: true, append: true });

  if (deps.runtimeBus) {
    emitToolReconciled(deps.runtimeBus, deps.emitterContext(turnId), {
      turnId,
      count: unresolved.length,
      callIds: unresolved.map((c) => c.id),
      toolNames: unresolved.map((c) => c.name),
      reason,
      timestamp: Date.now(),
    });
  }

  logger.warn('Orchestrator: reconciled unresolved tool calls', {
    count: unresolved.length,
    callIds: unresolved.map((c) => c.id),
    reason,
  });

  deps.setPendingToolCalls([]);
}
