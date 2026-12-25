import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineModule,
  projectAskedOrFrom,
  StartedFromSchema,
  type EventEnvelope,
  type GoodVibesModule,
  type ProjectResolver,
} from '@goodvibes/contracts';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { setupTriggerBusSubscriber } from './bus-subscriber.ts';
import { MOD_TRIGGERS_MIGRATIONS } from './migrations.ts';
import {
  extractValue, matchesCondition, MAX_TRIGGER_PAYLOAD_CHARS, numericOf,
  observationHash, redactPayloadForExtraction, stableText, storedObservation,
  textHash, toObservation, validateExtractorSpec,
  type ExtractorSpec, type TriggerObservation, type TriggerRuleOperator, type TriggerValue,
} from './extract.ts';
import {
  createActionGrant,
  executeActionGrant,
  redactActionGrant,
  redactApprovedAction,
  verifyActionGrant,
  type GrantExecutionResult,
  type RegisterGrantInput,
  type TriggerActionGrant,
  type TriggerApprovedAction,
} from './grants.ts';
import {
  StreamLineProcessor,
  type StreamLineEvent,
  type StreamProcessorStats,
  type StreamWatcherConfig,
} from './stream-watchers.ts';

export * from './extract.ts';
export * from './grants.ts';
export * from './stream-watchers.ts';

export interface TriggerRule {
  readonly id: string;
  readonly name: string;
  /** The project it was made in and runs in. Without one it runs in the project its event comes from. */
  readonly projectId?: string | undefined;
  readonly eventType: string;
  readonly operator: TriggerRuleOperator;
  readonly contains?: string | undefined;
  readonly targetValue?: string | undefined;
  readonly fromValue?: string | undefined;
  readonly extractor?: ExtractorSpec | undefined;
  readonly actionPrompt: string;
  readonly grantId?: string | undefined;
  readonly grantDigest?: string | undefined;
  readonly grantApprovedAction?: TriggerApprovedAction | undefined;
  readonly cooldownMs: number;
  readonly maxPerHour?: number | undefined;
  readonly enabled: boolean;
  readonly lastFiredAt?: number | undefined;
  readonly lastObservation?: TriggerObservation | undefined;
}

export interface TriggerFiringRecord {
  readonly id: string;
  readonly triggerId: string;
  readonly eventType: string;
  readonly observationHash: string;
  readonly observationSample: string;
  readonly grantId?: string | undefined;
  readonly status: 'pending' | 'fired' | 'grant_executed' | 'grant_refused' | 'grant_failed' | 'storm_capped';
  readonly detail?: string | undefined;
  readonly firedAt: number;
}

export interface TriggerEvaluationOutcome {
  readonly rule: TriggerRule;
  readonly observation: TriggerObservation;
  readonly firingId: string;
  readonly grantResult?: GrantExecutionResult | undefined;
}

export interface TriggerOriginSessionRecord {
  readonly sessionId: string;
  readonly triggerId?: string | undefined;
  readonly parentSessionId?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface TriggerEngineOptions {
  readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
  readonly defaultCwd?: string | (() => string | undefined) | undefined;
  readonly projectFolder?: ((projectId: string) => string | undefined) | undefined;
  readonly maxConcurrentTriggerRuns?: number | undefined;
  readonly originSessionTtlMs?: number | undefined;
  readonly useBubblewrap?: boolean | undefined;
  readonly boundary?: 'required' | 'host-allowed' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

export const DEFAULT_MAX_CONCURRENT_TRIGGER_RUNS = 8;
export const DEFAULT_ORIGIN_SESSION_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_CONCURRENT_TRIGGER_RUNS_LIMIT = 128;
const MAX_RETAINED_ORIGIN_SESSIONS = 10_000;

interface TriggerDbRow {
  readonly id: string;
  readonly name: string;
  readonly project_id: string | null;
  readonly event_type: string;
  readonly operator: string;
  readonly contains: string | null;
  readonly target_value: string | null;
  readonly from_value: string | null;
  readonly extractor_json: string | null;
  readonly action_prompt: string;
  readonly grant_id: string | null;
  readonly grant_digest: string | null;
  readonly grant_approved_action_json: string | null;
  readonly cooldown_ms: number;
  readonly max_per_hour: number | null;
  readonly enabled: number;
  readonly last_fired_at: number | null;
  readonly last_observation_json: string | null;
}

interface GrantDbRow {
  readonly id: string;
  readonly description: string;
  readonly command: string;
  readonly args_json: string;
  readonly cwd: string | null;
  readonly created_at: number;
  readonly confirmed_at: number;
  readonly confirmed_by: string;
  readonly digest: string;
  readonly approved_action_json: string;
}

interface FiringDbRow {
  readonly id: string;
  readonly trigger_id: string;
  readonly event_type: string;
  readonly observation_hash: string;
  readonly observation_sample: string;
  readonly grant_id: string | null;
  readonly status: string;
  readonly detail: string | null;
  readonly fired_at: number;
}

interface OriginSessionDbRow {
  readonly session_id: string;
  readonly trigger_id: string | null;
  readonly parent_session_id: string | null;
  readonly created_at: number;
  readonly expires_at: number;
}

function redactExtractorSpec(spec: ExtractorSpec, extraSecrets?: readonly string[]): ExtractorSpec {
  switch (spec.kind) {
    case 'raw':
      return spec;
    case 'jsonpath':
      return { kind: 'jsonpath', path: redactLocalText(spec.path, extraSecrets) };
    case 'regex':
      return {
        kind: 'regex',
        pattern: redactLocalText(spec.pattern, extraSecrets),
        ...(spec.group !== undefined ? { group: spec.group } : {}),
      };
    case 'jq':
      return { kind: 'jq', expr: redactLocalText(spec.expr, extraSecrets) };
  }
}

function redactTriggerObservation(obs: TriggerObservation, extraSecrets?: readonly string[]): TriggerObservation {
  const redactOpts = extraSecrets && extraSecrets.length > 0 ? { secretValues: extraSecrets } : undefined;
  const redactedValue = redactValue(obs.value, 'local', redactOpts) as TriggerObservation['value'];
  const rawStable = stableText(redactedValue);
  const redactedStable = redactLocalText(rawStable, extraSecrets);
  const redactedText = redactLocalText(obs.text, extraSecrets);
  const safeValue: TriggerObservation['value'] = redactedStable !== rawStable ? redactedStable : redactedValue;
  const safeHash = obs.truncated === true
    ? obs.hash
    : redactedText !== obs.text
      ? textHash(redactedText)
      : obs.hash;
  return {
    at: obs.at,
    value: safeValue,
    text: redactedText,
    numeric: numericOf(safeValue),
    hash: safeHash,
    ...(obs.truncated !== undefined ? { truncated: obs.truncated } : {}),
  };
}

export function redactTriggerRule(rule: TriggerRule, extraSecrets?: readonly string[]): TriggerRule {
  return {
    ...rule,
    name: redactLocalText(rule.name, extraSecrets),
    eventType: redactLocalText(rule.eventType, extraSecrets),
    actionPrompt: redactLocalText(rule.actionPrompt, extraSecrets),
    ...(rule.contains !== undefined ? { contains: redactLocalText(rule.contains, extraSecrets) } : {}),
    ...(rule.targetValue !== undefined ? { targetValue: redactLocalText(rule.targetValue, extraSecrets) } : {}),
    ...(rule.fromValue !== undefined ? { fromValue: redactLocalText(rule.fromValue, extraSecrets) } : {}),
    ...(rule.extractor !== undefined ? { extractor: redactExtractorSpec(rule.extractor, extraSecrets) } : {}),
    ...(rule.grantApprovedAction !== undefined ? { grantApprovedAction: redactApprovedAction(rule.grantApprovedAction, extraSecrets) } : {}),
    ...(rule.lastObservation !== undefined ? { lastObservation: redactTriggerObservation(rule.lastObservation, extraSecrets) } : {}),
  };
}

function parseOperator(raw: string | null | undefined): TriggerRuleOperator {
  switch (raw) {
    case 'equals':
    case 'changed':
    case 'transition':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return raw;
    default:
      return 'contains';
  }
}

function safeParseJson<T>(raw: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

const EMPTY_STREAM_STATS: StreamProcessorStats = Object.freeze({
  linesSeen: 0,
  matched: 0,
  emitted: 0,
  deduped: 0,
  droppedTotal: 0,
  truncatedTotal: 0,
  queued: 0,
});

export class TriggerEngine {
  private readonly streamWatchers = new Map<string, StreamLineProcessor>();
  private readonly activeGrantControllers = new Set<AbortController>();
  private readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
  private readonly defaultCwd?: string | (() => string | undefined) | undefined;
  private readonly projectFolder?: ((projectId: string) => string | undefined) | undefined;
  private readonly useBubblewrap?: boolean | undefined;
  private readonly boundary?: 'required' | 'host-allowed' | undefined;
  private readonly isolateNetwork?: boolean | undefined;
  private readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  private readonly maxConcurrentTriggerRuns: number;
  private readonly originSessionTtlMs: number;
  private activeTriggerRuns = 0;
  private disposed = false;

  constructor(
    private readonly db: Database,
    options?: TriggerEngineOptions,
  ) {
    this.isNeverRun = options?.isNeverRun;
    this.defaultCwd = options?.defaultCwd;
    this.projectFolder = options?.projectFolder;
    this.useBubblewrap = options?.useBubblewrap;
    this.boundary = options?.boundary;
    this.isolateNetwork = options?.isolateNetwork;
    this.getExtraSecrets = options?.getExtraSecrets;
    const rawCap = options?.maxConcurrentTriggerRuns ?? DEFAULT_MAX_CONCURRENT_TRIGGER_RUNS;
    this.maxConcurrentTriggerRuns = Math.max(
      1,
      Math.min(MAX_CONCURRENT_TRIGGER_RUNS_LIMIT, Math.floor(Number.isFinite(rawCap) ? rawCap : DEFAULT_MAX_CONCURRENT_TRIGGER_RUNS)),
    );
    const rawTtl = options?.originSessionTtlMs ?? DEFAULT_ORIGIN_SESSION_TTL_MS;
    this.originSessionTtlMs = Math.max(
      1_000,
      Math.min(30 * 86_400_000, Math.floor(Number.isFinite(rawTtl) ? rawTtl : DEFAULT_ORIGIN_SESSION_TTL_MS)),
    );
    this.ensureSchema();
  }

  private ensureSchema(): void {
    runSchemaMigrations(this.db, 'mod-triggers', MOD_TRIGGERS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });

    // Recover orphaned pending firings from a prior crashed/restarted process
    this.db.query(`
      UPDATE mod_trigger_firings
      SET status = 'grant_failed', detail = COALESCE(detail, 'Daemon restarted while action grant was pending')
      WHERE status = 'pending'
    `).run();

    // Prune expired persistent loop-breaker origin sessions on startup
    this.pruneExpiredOriginSessions(Date.now());
  }

  // ---- Persistent Loop-Breaker (triggerOriginSessions) ----

  markTriggerOriginSession(
    sessionId: string,
    opts?: {
      readonly triggerId?: string | undefined;
      readonly parentSessionId?: string | undefined;
      readonly ttlMs?: number | undefined;
      readonly now?: number | undefined;
    },
  ): TriggerOriginSessionRecord {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    const cleanId = sessionId.trim();
    if (!cleanId) throw new Error('sessionId cannot be empty');
    const now = opts?.now ?? Date.now();
    const ttlMs = Math.max(
      1,
      Math.min(30 * 86_400_000, Math.floor(opts?.ttlMs ?? this.originSessionTtlMs)),
    );
    const expiresAt = now + ttlMs;
    const triggerId = opts?.triggerId?.trim() || undefined;
    const parentSessionId = opts?.parentSessionId?.trim() || undefined;
    this.db.transaction(() => {
      this.db.query('DELETE FROM mod_trigger_origin_sessions WHERE expires_at <= ?').run(now);
      this.db.query(`
        INSERT INTO mod_trigger_origin_sessions (session_id, trigger_id, parent_session_id, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          trigger_id = COALESCE(excluded.trigger_id, mod_trigger_origin_sessions.trigger_id),
          parent_session_id = COALESCE(excluded.parent_session_id, mod_trigger_origin_sessions.parent_session_id),
          expires_at = MAX(mod_trigger_origin_sessions.expires_at, excluded.expires_at)
      `).run(cleanId, triggerId ?? null, parentSessionId ?? null, now, expiresAt);
      this.db.query(`
        DELETE FROM mod_trigger_origin_sessions
        WHERE session_id NOT IN (
          SELECT session_id FROM mod_trigger_origin_sessions ORDER BY expires_at DESC, rowid DESC LIMIT ?
        )
      `).run(MAX_RETAINED_ORIGIN_SESSIONS);
    })();
    return {
      sessionId: cleanId,
      ...(triggerId !== undefined ? { triggerId } : {}),
      ...(parentSessionId !== undefined ? { parentSessionId } : {}),
      createdAt: now,
      expiresAt,
    };
  }

  isTriggerOriginSession(sessionId: string, now = Date.now()): boolean {
    if (this.disposed) return false;
    const cleanId = sessionId.trim();
    if (!cleanId) return false;
    const row = this.db.query<{ expires_at: number }, [string, number]>(
      'SELECT expires_at FROM mod_trigger_origin_sessions WHERE session_id = ? AND expires_at > ?',
    ).get(cleanId, now);
    return row !== null;
  }

  clearTriggerOriginSession(sessionId: string): boolean {
    if (this.disposed) return false;
    const cleanId = sessionId.trim();
    if (!cleanId) return false;
    return this.db.query('DELETE FROM mod_trigger_origin_sessions WHERE session_id = ?').run(cleanId).changes > 0;
  }

  propagateTriggerOriginSession(
    parentSessionId: string,
    childSessionId: string,
    opts?: { readonly ttlMs?: number | undefined; readonly now?: number | undefined },
  ): boolean {
    if (this.disposed) return false;
    const now = opts?.now ?? Date.now();
    const parent = this.db.query<OriginSessionDbRow, [string, number]>(
      'SELECT * FROM mod_trigger_origin_sessions WHERE session_id = ? AND expires_at > ?',
    ).get(parentSessionId.trim(), now);
    if (!parent) return false;
    this.markTriggerOriginSession(childSessionId, {
      ...(parent.trigger_id !== null ? { triggerId: parent.trigger_id } : {}),
      parentSessionId: parent.session_id,
      ttlMs: opts?.ttlMs ?? Math.max(1, parent.expires_at - now),
      now,
    });
    return true;
  }

  pruneExpiredOriginSessions(now = Date.now()): number {
    if (this.disposed) return 0;
    return this.db.query('DELETE FROM mod_trigger_origin_sessions WHERE expires_at <= ?').run(now).changes;
  }

  listTriggerOriginSessions(now = Date.now()): TriggerOriginSessionRecord[] {
    if (this.disposed) return [];
    const rows = this.db.query<OriginSessionDbRow, [number]>(
      'SELECT * FROM mod_trigger_origin_sessions WHERE expires_at > ? ORDER BY created_at DESC, rowid DESC',
    ).all(now);
    return rows.map((r) => ({
      sessionId: r.session_id,
      ...(r.trigger_id !== null ? { triggerId: r.trigger_id } : {}),
      ...(r.parent_session_id !== null ? { parentSessionId: r.parent_session_id } : {}),
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    }));
  }

  // ---- Global Storm Cap (maxConcurrentTriggerRuns) ----

  isDisposed(): boolean {
    return this.disposed;
  }

  getActiveTriggerRunCount(): number {
    return this.activeTriggerRuns;
  }

  getMaxConcurrentTriggerRuns(): number {
    return this.maxConcurrentTriggerRuns;
  }

  tryAcquireTriggerRunSlot(): boolean {
    if (this.disposed) return false;
    if (this.activeTriggerRuns >= this.maxConcurrentTriggerRuns) return false;
    this.activeTriggerRuns += 1;
    return true;
  }

  releaseTriggerRunSlot(): void {
    if (this.disposed) return;
    if (this.activeTriggerRuns > 0) {
      this.activeTriggerRuns -= 1;
    }
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.getExtraSecrets?.();
  }

  // ---- Action Grants ----

  registerGrant(input: RegisterGrantInput): TriggerActionGrant {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    const previous = this.getGrant(input.id.trim());
    const grant = createActionGrant(input, previous, this.extraSecrets());
    this.db.query(`
      INSERT OR REPLACE INTO mod_trigger_grants
      (id, description, command, args_json, cwd, created_at, confirmed_at, confirmed_by, digest, approved_action_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      grant.id,
      grant.description,
      grant.command,
      JSON.stringify(grant.args),
      grant.cwd ?? null,
      grant.createdAt,
      grant.confirmedAt,
      grant.confirmedBy,
      grant.digest,
      JSON.stringify(grant.approvedAction),
    );
    return grant;
  }

  getGrant(id: string): TriggerActionGrant | undefined {
    if (this.disposed) return undefined;
    const r = this.db.query<GrantDbRow, [string]>(
      'SELECT * FROM mod_trigger_grants WHERE id = ?',
    ).get(id);
    if (!r) return undefined;
    const args = safeParseJson<string[]>(r.args_json) ?? [];
    const approvedAction = safeParseJson<TriggerApprovedAction>(r.approved_action_json);
    if (!approvedAction) return undefined;
    return Object.freeze({
      id: r.id,
      description: r.description,
      command: r.command,
      args: Object.freeze(args),
      ...(r.cwd !== null ? { cwd: r.cwd } : {}),
      createdAt: r.created_at,
      confirmedAt: r.confirmed_at,
      confirmedBy: r.confirmed_by,
      digest: r.digest,
      approvedAction,
    });
  }

  listGrants(): TriggerActionGrant[] {
    if (this.disposed) return [];
    const rows = this.db.query<GrantDbRow, []>(
      'SELECT * FROM mod_trigger_grants ORDER BY confirmed_at DESC, rowid DESC',
    ).all();
    const extra = this.extraSecrets();
    const result: TriggerActionGrant[] = [];
    for (const r of rows) {
      const g = this.getGrant(r.id);
      if (g) result.push(redactActionGrant(g, extra));
    }
    return result;
  }

  revokeGrant(id: string): boolean {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    return this.db.query('DELETE FROM mod_trigger_grants WHERE id = ?').run(id).changes > 0;
  }

  async executeGrant(
    grantId: string,
    pinnedDigest: string,
    timeoutMs?: number,
    pinnedAction?: TriggerApprovedAction,
    options?: {
      readonly requirePinnedAction?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
      /** Where the command runs when the grant names no folder of its own. */
      readonly cwd?: string | undefined;
    },
  ): Promise<GrantExecutionResult> {
    if (this.disposed) {
      return {
        ok: false,
        refused: true,
        exitCode: -1,
        stdout: '',
        stderr: 'TriggerEngine is disposed',
        error: 'TriggerEngine is disposed',
      };
    }
    const grant = this.getGrant(grantId);
    const controller = new AbortController();
    const externalSignal = options?.signal;
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    this.activeGrantControllers.add(controller);
    const defaultCwd = options?.cwd ?? this.defaultCwd;
    try {
      return await executeActionGrant(grant, pinnedDigest, {
        pinnedAction,
        isNeverRun: this.isNeverRun,
        ...(defaultCwd !== undefined ? { defaultCwd } : {}),
        ...(this.useBubblewrap !== undefined ? { useBubblewrap: this.useBubblewrap } : {}),
        ...(this.boundary !== undefined ? { boundary: this.boundary } : {}),
        ...(this.isolateNetwork !== undefined ? { isolateNetwork: this.isolateNetwork } : {}),
        ...(this.getExtraSecrets !== undefined ? { getExtraSecrets: this.getExtraSecrets } : {}),
        signal: controller.signal,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(options?.requirePinnedAction !== undefined ? { requirePinnedAction: options.requirePinnedAction } : {}),
      });
    } finally {
      this.activeGrantControllers.delete(controller);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  // ---- Trigger Rules ----

  create(input: {
    readonly name: string;
    readonly projectId?: string | undefined;
    readonly eventType: string;
    readonly operator?: TriggerRuleOperator | undefined;
    readonly contains?: string | undefined;
    readonly targetValue?: string | undefined;
    readonly fromValue?: string | undefined;
    readonly extractor?: ExtractorSpec | undefined;
    readonly actionPrompt: string;
    readonly grantId?: string | undefined;
    readonly grantDigest?: string | undefined;
    readonly cooldownMs?: number | undefined;
    readonly maxPerHour?: number | undefined;
  }): TriggerRule {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    const extra = this.extraSecrets();
    const name = redactLocalText(input.name.trim(), extra);
    const eventType = redactLocalText(input.eventType.trim(), extra);
    const actionPrompt = redactLocalText(input.actionPrompt.trim(), extra);
    const operator: TriggerRuleOperator = input.operator ?? 'contains';
    const rawTarget = input.targetValue ?? input.contains;
    const targetValue = rawTarget !== undefined ? redactLocalText(rawTarget, extra) : undefined;
    const fromValue = input.fromValue !== undefined ? redactLocalText(input.fromValue, extra) : undefined;
    if (!name || !eventType || !actionPrompt) {
      throw new Error('Trigger name, eventType, and actionPrompt cannot be empty');
    }
    if (operator === 'gt' || operator === 'gte' || operator === 'lt' || operator === 'lte') {
      if (targetValue === undefined || numericOf(targetValue) === null) {
        throw new Error(`Trigger operator "${operator}" requires a finite numeric targetValue`);
      }
    }
    let safeExtractor: ExtractorSpec | undefined;
    if (input.extractor) {
      validateExtractorSpec(input.extractor);
      safeExtractor = redactExtractorSpec(input.extractor, extra);
      validateExtractorSpec(safeExtractor);
    }

    let grantId: string | undefined;
    let grantDigest: string | undefined;
    let grantApprovedAction: TriggerApprovedAction | undefined;
    if (input.grantId !== undefined) {
      const grant = this.verifiedGrant(input.grantId, input.grantDigest);
      grantId = grant.id;
      grantDigest = grant.digest;
      grantApprovedAction = grant.approvedAction;
    }

    const id = `trig_${randomUUID().slice(0, 10)}`;
    const cooldownMs = Math.max(0, input.cooldownMs ?? 0);
    const maxPerHour = input.maxPerHour !== undefined ? Math.max(1, Math.min(Math.floor(input.maxPerHour), 10_000)) : undefined;

    this.db.query(`
      INSERT INTO mod_triggers
      (id, name, project_id, event_type, operator, contains, target_value, from_value, extractor_json, action_prompt, grant_id, grant_digest, grant_approved_action_json, cooldown_ms, max_per_hour, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      id,
      name,
      input.projectId ?? null,
      eventType,
      operator,
      targetValue ?? null,
      targetValue ?? null,
      fromValue ?? null,
      safeExtractor ? JSON.stringify(safeExtractor) : null,
      actionPrompt,
      grantId ?? null,
      grantDigest ?? null,
      grantApprovedAction ? JSON.stringify(grantApprovedAction) : null,
      cooldownMs,
      maxPerHour ?? null,
    );

    return redactTriggerRule({
      id,
      name,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      eventType,
      operator,
      ...(targetValue !== undefined ? { contains: targetValue, targetValue } : {}),
      ...(fromValue !== undefined ? { fromValue } : {}),
      ...(safeExtractor ? { extractor: safeExtractor } : {}),
      actionPrompt,
      ...(grantId !== undefined ? { grantId, grantDigest, grantApprovedAction } : {}),
      cooldownMs,
      ...(maxPerHour !== undefined ? { maxPerHour } : {}),
      enabled: true,
    }, extra);
  }

  private verifiedGrant(grantId: string, grantDigest?: string): TriggerActionGrant {
    const grant = this.getGrant(grantId);
    const verified = verifyActionGrant(grant, grantDigest ?? grant?.digest ?? '');
    if (!verified.ok) throw new Error(verified.reason);
    return verified.grant;
  }

  /** Has a trigger run the command of a grant as it is now, or with `null` send its prompt again. */
  setGrant(id: string, grantId: string | null): TriggerRule | undefined {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    const grant = grantId === null ? undefined : this.verifiedGrant(grantId);
    this.db.query('UPDATE mod_triggers SET grant_id = ?, grant_digest = ?, grant_approved_action_json = ? WHERE id = ?')
      .run(grant?.id ?? null, grant?.digest ?? null, grant ? JSON.stringify(grant.approvedAction) : null, id);
    return this.list().find((rule) => rule.id === id);
  }

  private listRaw(): TriggerRule[] {
    if (this.disposed) return [];
    return this.db.query<TriggerDbRow, []>(
      'SELECT * FROM mod_triggers ORDER BY rowid DESC',
    ).all().map((r) => {
      const target = r.target_value ?? r.contains ?? undefined;
      const extractor = safeParseJson<ExtractorSpec>(r.extractor_json);
      const lastObservation = safeParseJson<TriggerObservation>(r.last_observation_json);
      const grantApprovedAction = safeParseJson<TriggerApprovedAction>(r.grant_approved_action_json);
      return {
        id: r.id,
        name: r.name,
        ...(r.project_id !== null ? { projectId: r.project_id } : {}),
        eventType: r.event_type,
        operator: parseOperator(r.operator),
        ...(target !== undefined ? { contains: target, targetValue: target } : {}),
        ...(r.from_value !== null ? { fromValue: r.from_value } : {}),
        ...(extractor ? { extractor } : {}),
        actionPrompt: r.action_prompt,
        ...(r.grant_id !== null ? { grantId: r.grant_id } : {}),
        ...(r.grant_digest !== null ? { grantDigest: r.grant_digest } : {}),
        ...(grantApprovedAction ? { grantApprovedAction } : {}),
        cooldownMs: r.cooldown_ms,
        ...(r.max_per_hour !== null ? { maxPerHour: r.max_per_hour } : {}),
        enabled: r.enabled === 1,
        ...(r.last_fired_at !== null ? { lastFiredAt: r.last_fired_at } : {}),
        ...(lastObservation ? { lastObservation } : {}),
      };
    });
  }

  list(): TriggerRule[] {
    const extra = this.extraSecrets();
    return this.listRaw().map((rule) => redactTriggerRule(rule, extra));
  }

  delete(id: string): boolean {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    this.db.query('DELETE FROM mod_trigger_rate_overflow WHERE trigger_id = ?').run(id);
    return this.db.query('DELETE FROM mod_triggers WHERE id = ?').run(id).changes > 0;
  }

  listFirings(triggerId?: string, limit = 50): TriggerFiringRecord[] {
    if (this.disposed) return [];
    const cap = Math.max(1, Math.min(limit, 500));
    const rows = triggerId
      ? this.db.query<FiringDbRow, [string, number]>(
          'SELECT * FROM mod_trigger_firings WHERE trigger_id = ? ORDER BY fired_at DESC, rowid DESC LIMIT ?',
        ).all(triggerId, cap)
      : this.db.query<FiringDbRow, [number]>(
          'SELECT * FROM mod_trigger_firings ORDER BY fired_at DESC, rowid DESC LIMIT ?',
        ).all(cap);
    const extra = this.extraSecrets();
    return rows.map((r) => ({
      id: r.id,
      triggerId: r.trigger_id,
      eventType: redactLocalText(r.event_type, extra),
      observationHash: r.observation_hash,
      observationSample: redactLocalText(r.observation_sample, extra),
      ...(r.grant_id !== null ? { grantId: r.grant_id } : {}),
      status: r.status as TriggerFiringRecord['status'],
      ...(r.detail !== null ? { detail: redactLocalText(r.detail, extra) } : {}),
      firedAt: r.fired_at,
    }));
  }

  private countFiringsInLastHour(triggerId: string, now: number): number {
    const cutoff = now - 3_600_000;
    const direct = this.db.query<{ cnt: number }, [string, number]>(
      'SELECT COUNT(*) AS cnt FROM mod_trigger_firings WHERE trigger_id = ? AND fired_at >= ?',
    ).get(triggerId, cutoff)?.cnt ?? 0;
    const overflow = this.db.query<{ cnt: number }, [string, number]>(
      'SELECT COALESCE(SUM(count), 0) AS cnt FROM mod_trigger_rate_overflow WHERE trigger_id = ? AND bucket_ms >= ?',
    ).get(triggerId, Math.floor(cutoff / 1_000) * 1_000)?.cnt ?? 0;
    return direct + overflow;
  }

  private redactFullObservation(obs: TriggerObservation): TriggerObservation {
    const extra = this.extraSecrets();
    const redactOpts = extra && extra.length > 0 ? { secretValues: extra } : undefined;
    const redactedValue = redactValue(obs.value, 'local', redactOpts) as TriggerObservation['value'];
    const rawStable = stableText(redactedValue);
    const redactedText = redactLocalText(rawStable, extra);
    const safeValue: TriggerObservation['value'] = redactedText !== rawStable ? redactedText : redactedValue;
    const safeHash = obs.truncated === true ? observationHash(obs) : textHash(redactedText);
    return {
      at: obs.at,
      value: safeValue,
      text: redactedText,
      numeric: numericOf(safeValue),
      hash: safeHash,
      ...(obs.truncated !== undefined ? { truncated: obs.truncated } : {}),
    };
  }

  private redactObservationForStorage(obs: TriggerObservation): TriggerObservation {
    return storedObservation(this.redactFullObservation(obs));
  }

  private recordFiring(
    triggerId: string,
    eventType: string,
    obs: TriggerObservation,
    status: TriggerFiringRecord['status'],
    now: number,
    grantId?: string,
    detail?: string,
  ): string {
    const id = `fire_${randomUUID().slice(0, 10)}`;
    const extra = this.extraSecrets();
    const safeEventType = redactLocalText(eventType.trim(), extra);
    const stored = this.redactObservationForStorage(obs);
    const safeDetail = detail !== undefined ? redactLocalText(detail, extra) : null;
    this.db.query(`
      INSERT INTO mod_trigger_firings
      (id, trigger_id, event_type, observation_hash, observation_sample, grant_id, status, detail, fired_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, triggerId, safeEventType, stored.hash, stored.text, grantId ?? null, status, safeDetail, now);
    const cutoff = now - 3_600_000;
    // Keep firings table bounded (latest 2000 rows), preserving active 1-hour rate-limit history ONLY for rules with max_per_hour
    this.db.query(`
      DELETE FROM mod_trigger_firings
      WHERE id NOT IN (SELECT id FROM mod_trigger_firings ORDER BY fired_at DESC, rowid DESC LIMIT 2000)
        AND (
          fired_at < ?
          OR trigger_id NOT IN (SELECT id FROM mod_triggers WHERE max_per_hour IS NOT NULL)
        )
    `).run(cutoff);
    // Prune expired overflow rate-limit buckets (> 1h old)
    this.db.query('DELETE FROM mod_trigger_rate_overflow WHERE bucket_ms < ?').run(Math.floor(cutoff / 1_000) * 1_000);

    // Hard global ceiling (25,000 rows) that NEVER evicts another rule's active <1h rate-limit history:
    // 1) First evict expired (>1h) or non-rate-limited rows even if they are within the latest 2,000.
    // 2) If active <1h rate-limited rows alone still exceed 25,000, cap fairly per rule and roll up evicted
    //    active counts into `mod_trigger_rate_overflow` so `maxPerHour` limits remain intact for every rule.
    const totalRow = this.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM mod_trigger_firings').get();
    if ((totalRow?.cnt ?? 0) > 25_000) {
      this.db.query(`
        DELETE FROM mod_trigger_firings
        WHERE fired_at < ?
          OR trigger_id NOT IN (SELECT id FROM mod_triggers WHERE max_per_hour IS NOT NULL)
      `).run(cutoff);

      const remainingRow = this.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM mod_trigger_firings').get();
      if ((remainingRow?.cnt ?? 0) > 25_000) {
        const distinctRules = this.db.query<{ cnt: number }, []>(
          'SELECT COUNT(DISTINCT trigger_id) AS cnt FROM mod_trigger_firings',
        ).get()?.cnt ?? 1;
        const perRuleKeep = Math.max(1, Math.floor(25_000 / Math.max(1, distinctRules)));
        const excessRows = this.db.query<{ id: string; trigger_id: string; fired_at: number }, [number]>(`
          SELECT id, trigger_id, fired_at
          FROM (
            SELECT id, trigger_id, fired_at,
                   ROW_NUMBER() OVER (PARTITION BY trigger_id ORDER BY fired_at DESC, rowid DESC) AS rn
            FROM mod_trigger_firings
          )
          WHERE rn > ?
        `).all(perRuleKeep);

        if (excessRows.length > 0) {
          const upsertOverflow = this.db.query(`
            INSERT INTO mod_trigger_rate_overflow (trigger_id, bucket_ms, count)
            VALUES (?, ?, 1)
            ON CONFLICT(trigger_id, bucket_ms) DO UPDATE SET count = count + 1
          `);
          const deleteExcess = this.db.query('DELETE FROM mod_trigger_firings WHERE id = ?');
          for (const ex of excessRows) {
            if (ex.fired_at >= cutoff) {
              upsertOverflow.run(ex.trigger_id, Math.floor(ex.fired_at / 1_000) * 1_000);
            }
            deleteExcess.run(ex.id);
          }
        }
      }
    }
    return id;
  }

  private updateFiringStatus(
    firingId: string,
    status: TriggerFiringRecord['status'],
    detail?: string,
  ): void {
    if (this.disposed) return;
    const safeDetail = detail !== undefined ? redactLocalText(detail, this.extraSecrets()) : null;
    try {
      this.db.query('UPDATE mod_trigger_firings SET status = ?, detail = ? WHERE id = ?').run(
        status,
        safeDetail,
        firingId,
      );
    } catch (err) {
      if (this.disposed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  markFiringStormCapped(firingId: string, detail?: string): void {
    this.updateFiringStatus(
      firingId,
      'storm_capped',
      detail ?? `Trigger storm cap reached (${this.maxConcurrentTriggerRuns} concurrent runs)`,
    );
  }

  private evaluateInternal(
    eventType: string,
    payloadText: string,
    now: number,
    executeGrants: boolean,
  ): Array<{
    readonly rule: TriggerRule;
    readonly observation: TriggerObservation;
    readonly firingId: string;
  }> {
    if (this.disposed) return [];
    const extra = this.extraSecrets();
    const safeEventType = redactLocalText(eventType.trim(), extra);
    const runAtomic = this.db.transaction(() => {
      const matches: Array<{
        readonly rule: TriggerRule;
        readonly observation: TriggerObservation;
        readonly firingId: string;
      }> = [];
      let cachedSafePayload: string | undefined;
      const getSafePayload = (): string => {
        if (cachedSafePayload === undefined) {
          cachedSafePayload = redactPayloadForExtraction(payloadText, extra);
        }
        return cachedSafePayload;
      };
      for (const rule of this.listRaw()) {
        if (!rule.enabled) continue;
        // When evaluating without grant execution (e.g. `executeGrants: false`/omitted),
        // skip grant-backed rules completely so we never consume their cooldown, maxPerHour,
        // or last_observation_json or log false `'fired'` rows without executing the grant.
        if (!executeGrants && rule.grantId) continue;
        if (rule.eventType !== '*' && rule.eventType !== safeEventType && rule.eventType !== eventType) continue;

        let safeExtracted: TriggerValue;
        try {
          safeExtracted = extractValue(getSafePayload(), rule.extractor);
        } catch {
          continue;
        }
        const safeObs = this.redactFullObservation(toObservation(safeExtracted, now));
        const safeCompact = storedObservation(safeObs);

        const matched = matchesCondition({
          operator: rule.operator,
          current: safeObs,
          previous: rule.lastObservation,
          targetValue: rule.targetValue ?? rule.contains,
          fromValue: rule.fromValue,
        });

        // Always persist the redacted latest observation so `changed` and `transition` have accurate prior state
        this.db.query('UPDATE mod_triggers SET last_observation_json = ? WHERE id = ?').run(
          JSON.stringify(safeCompact),
          rule.id,
        );

        if (!matched) continue;
        if (rule.lastFiredAt !== undefined && now - rule.lastFiredAt < rule.cooldownMs) continue;
        if (rule.maxPerHour !== undefined && this.countFiringsInLastHour(rule.id, now) >= rule.maxPerHour) continue;

        this.db.query('UPDATE mod_triggers SET last_fired_at = ? WHERE id = ?').run(now, rule.id);
        const initialStatus: TriggerFiringRecord['status'] =
          executeGrants && rule.grantId ? 'pending' : 'fired';
        const firingId = this.recordFiring(
          rule.id,
          safeEventType,
          safeCompact,
          initialStatus,
          now,
          rule.grantId,
        );
        matches.push({
          rule: { ...rule, lastFiredAt: now, lastObservation: safeCompact },
          observation: safeCompact,
          firingId,
        });
      }
      return matches;
    });
    return runAtomic.immediate();
  }

  evaluateDetailed(
    eventType: string,
    payloadText: string,
    now = Date.now(),
    originSessionId?: string,
  ): TriggerEvaluationOutcome[] {
    if (originSessionId && this.isTriggerOriginSession(originSessionId, now)) {
      return [];
    }
    const extra = this.extraSecrets();
    return this.evaluateInternal(eventType, payloadText, now, false).map((m) => ({
      ...m,
      rule: redactTriggerRule(m.rule, extra),
    }));
  }

  evaluate(
    eventType: string,
    payloadText: string,
    now = Date.now(),
    originSessionId?: string,
  ): TriggerRule[] {
    return this.evaluateDetailed(eventType, payloadText, now, originSessionId).map((m) => m.rule);
  }

  async evaluateAndExecute(
    eventType: string,
    payloadText: string,
    now = Date.now(),
    originSessionId?: string,
    /** The folder of the project the event comes from, for rules that belong to no project. */
    eventFolder?: string,
  ): Promise<TriggerEvaluationOutcome[]> {
    if (this.disposed) return [];
    if (originSessionId && this.isTriggerOriginSession(originSessionId, now)) {
      return [];
    }
    const matched = this.evaluateInternal(eventType, payloadText, now, true);
    const outcomes: TriggerEvaluationOutcome[] = [];
    const extra = this.extraSecrets();
    for (const m of matched) {
      if (this.disposed) break;
      const safeRule = redactTriggerRule(m.rule, extra);
      if (m.rule.grantId) {
        if (!m.rule.grantApprovedAction) {
          const corruptMsg = `Trigger "${m.rule.id}" is missing a valid independently pinned action record for grant "${m.rule.grantId}"; refusing to fire`;
          this.updateFiringStatus(m.firingId, 'grant_refused', corruptMsg);
          outcomes.push({
            rule: safeRule,
            observation: m.observation,
            firingId: m.firingId,
            grantResult: {
              ok: false,
              refused: true,
              exitCode: -1,
              stdout: '',
              stderr: '',
              error: corruptMsg,
            },
          });
          continue;
        }
        if (!this.tryAcquireTriggerRunSlot()) {
          const capMsg = `Trigger storm cap reached (${this.maxConcurrentTriggerRuns} concurrent runs)`;
          this.updateFiringStatus(m.firingId, 'grant_refused', capMsg);
          outcomes.push({
            rule: safeRule,
            observation: m.observation,
            firingId: m.firingId,
            grantResult: {
              ok: false,
              refused: true,
              exitCode: -1,
              stdout: '',
              stderr: capMsg,
              error: capMsg,
            },
          });
          continue;
        }
        try {
          const res = await this.executeGrant(
            m.rule.grantId,
            m.rule.grantDigest ?? '',
            undefined,
            m.rule.grantApprovedAction,
            {
              requirePinnedAction: true,
              cwd: m.rule.projectId ? this.projectFolder?.(m.rule.projectId) : eventFolder,
            },
          );
          if (this.disposed) break;
          const postExtra = this.extraSecrets();
          const safeRes: GrantExecutionResult = {
            ...res,
            stdout: redactLocalText(res.stdout, postExtra),
            stderr: redactLocalText(res.stderr, postExtra),
            ...(res.error !== undefined ? { error: redactLocalText(res.error, postExtra) } : {}),
          };
          const status: TriggerFiringRecord['status'] = safeRes.ok
            ? 'grant_executed'
            : safeRes.refused
              ? 'grant_refused'
              : 'grant_failed';
          const safeStderr = safeRes.stderr.slice(0, 200);
          const detail = safeRes.error ?? (safeRes.ok ? `exit=${safeRes.exitCode}` : `exit=${safeRes.exitCode}: ${safeStderr}`);
          this.updateFiringStatus(m.firingId, status, detail);
          outcomes.push({ rule: safeRule, observation: m.observation, firingId: m.firingId, grantResult: safeRes });
        } catch (err) {
          if (this.disposed) break;
          const errMsg = redactLocalText(err instanceof Error ? err.message : String(err), this.extraSecrets());
          this.updateFiringStatus(m.firingId, 'grant_failed', errMsg.slice(0, 240));
          outcomes.push({
            rule: safeRule,
            observation: m.observation,
            firingId: m.firingId,
            grantResult: {
              ok: false,
              refused: false,
              exitCode: -1,
              stdout: '',
              stderr: errMsg,
              error: errMsg,
            },
          });
        } finally {
          this.releaseTriggerRunSlot();
        }
      } else {
        outcomes.push({ rule: safeRule, observation: m.observation, firingId: m.firingId });
      }
    }
    return outcomes;
  }

  // ---- Stream Line Watchers ----

  createStreamWatcher(config: Omit<StreamWatcherConfig, 'id'> & { readonly id?: string | undefined }): {
    readonly id: string;
    readonly eventType: string;
  } {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    const id = config.id?.trim() || `stream_${randomUUID().slice(0, 10)}`;
    if (!this.streamWatchers.has(id) && this.streamWatchers.size >= 64) {
      throw new Error('Maximum stream watcher limit (64) reached');
    }
    const safeEventType = redactLocalText(config.eventType.trim(), this.extraSecrets());
    const proc = new StreamLineProcessor({
      ...config,
      id,
      eventType: safeEventType,
      getExtraSecrets: config.getExtraSecrets ?? this.getExtraSecrets,
    });
    this.streamWatchers.set(id, proc);
    return { id, eventType: proc.eventType };
  }

  pushStreamChunk(id: string, chunk: string, now = Date.now(), originSessionId?: string): {
    readonly events: readonly StreamLineEvent[];
    readonly fired: readonly TriggerRule[];
    readonly outcomes: readonly TriggerEvaluationOutcome[];
    readonly stats: StreamProcessorStats;
  } {
    if (this.disposed) {
      return { events: [], fired: [], outcomes: [], stats: EMPTY_STREAM_STATS };
    }
    const proc = this.streamWatchers.get(id);
    if (!proc) throw new Error(`Stream watcher not found: ${id}`);
    if (originSessionId && this.isTriggerOriginSession(originSessionId, now)) {
      return { events: [], fired: [], outcomes: [], stats: proc.stats() };
    }
    const events = proc.push(chunk, now);
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      outcomes.push(...this.evaluateDetailed(ev.eventType, ev.line, ev.at, originSessionId));
    }
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats: proc.stats() };
  }

  async pushStreamChunkAndExecute(id: string, chunk: string, now = Date.now(), originSessionId?: string): Promise<{
    readonly events: readonly StreamLineEvent[];
    readonly fired: readonly TriggerRule[];
    readonly outcomes: readonly TriggerEvaluationOutcome[];
    readonly stats: StreamProcessorStats;
  }> {
    if (this.disposed) {
      return { events: [], fired: [], outcomes: [], stats: EMPTY_STREAM_STATS };
    }
    const proc = this.streamWatchers.get(id);
    if (!proc) throw new Error(`Stream watcher not found: ${id}`);
    if (originSessionId && this.isTriggerOriginSession(originSessionId, now)) {
      return { events: [], fired: [], outcomes: [], stats: proc.stats() };
    }
    const events = proc.push(chunk, now);
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      if (this.disposed) break;
      outcomes.push(...(await this.evaluateAndExecute(ev.eventType, ev.line, ev.at, originSessionId)));
    }
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats: proc.stats() };
  }

  flushStreamWatcher(id: string, finish = false, now = Date.now(), originSessionId?: string): {
    readonly events: readonly StreamLineEvent[];
    readonly fired: readonly TriggerRule[];
    readonly outcomes: readonly TriggerEvaluationOutcome[];
    readonly stats: StreamProcessorStats;
  } {
    if (this.disposed) {
      return { events: [], fired: [], outcomes: [], stats: EMPTY_STREAM_STATS };
    }
    const proc = this.streamWatchers.get(id);
    if (!proc) throw new Error(`Stream watcher not found: ${id}`);
    if (originSessionId && this.isTriggerOriginSession(originSessionId, now)) {
      return { events: [], fired: [], outcomes: [], stats: proc.stats() };
    }
    const events = finish ? proc.finish(now) : proc.flush();
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      outcomes.push(...this.evaluateDetailed(ev.eventType, ev.line, ev.at, originSessionId));
    }
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats: proc.stats() };
  }

  async flushStreamWatcherAndExecute(id: string, finish = false, now = Date.now(), originSessionId?: string): Promise<{
    readonly events: readonly StreamLineEvent[];
    readonly fired: readonly TriggerRule[];
    readonly outcomes: readonly TriggerEvaluationOutcome[];
    readonly stats: StreamProcessorStats;
  }> {
    if (this.disposed) {
      return { events: [], fired: [], outcomes: [], stats: EMPTY_STREAM_STATS };
    }
    const proc = this.streamWatchers.get(id);
    if (!proc) throw new Error(`Stream watcher not found: ${id}`);
    if (originSessionId && this.isTriggerOriginSession(originSessionId, now)) {
      return { events: [], fired: [], outcomes: [], stats: proc.stats() };
    }
    const events = finish ? proc.finish(now) : proc.flush();
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      if (this.disposed) break;
      outcomes.push(...(await this.evaluateAndExecute(ev.eventType, ev.line, ev.at, originSessionId)));
    }
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats: proc.stats() };
  }

  removeStreamWatcher(id: string): boolean {
    if (this.disposed) return false;
    return this.streamWatchers.delete(id);
  }

  listStreamWatchers(): Array<{ readonly id: string; readonly eventType: string; readonly stats: StreamProcessorStats }> {
    if (this.disposed) return [];
    return [...this.streamWatchers.values()].map((p) => ({
      id: p.id,
      eventType: p.eventType,
      stats: p.stats(),
    }));
  }

  clearStreamWatchers(): void {
    this.streamWatchers.clear();
  }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.activeGrantControllers) {
      try {
        controller.abort(new Error('TriggerEngine disposed'));
      } catch {
        // ignore abort errors
      }
    }
    this.activeGrantControllers.clear();
    try {
      this.db.query(`
        UPDATE mod_trigger_firings
        SET status = 'grant_failed', detail = COALESCE(detail, 'TriggerEngine disposed while action grant was pending')
        WHERE status = 'pending'
      `).run();
    } catch (err) {
      if (!(err instanceof Error && /closed/i.test(err.message))) {
        // best-effort finalization on dispose
      }
    }
    this.activeTriggerRuns = 0;
    this.clearStreamWatchers();
  }
}

const extractorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('raw') }),
  z.object({ kind: z.literal('jsonpath'), path: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('regex'), pattern: z.string().min(1).max(256), group: z.number().int().min(0).max(20).optional() }),
  z.object({ kind: z.literal('jq'), expr: z.string().min(1).max(512) }),
]);

export interface PromptTriggerDispatchContext {
  /**
   * Always `true`: `mod-triggers` acquired one concurrency slot via
   * `TriggerEngine.tryAcquireTriggerRunSlot()` before invoking `onPromptTrigger`.
   * Callers MUST NOT call `tryAcquireTriggerRunSlot()` a second time for the same run.
   */
  readonly slotAcquired: true;
  /** Monotonic `mod-triggers` module setup generation that owns this dispatch. */
  readonly generation: number;
  /** The specific `TriggerEngine` instance that owns this dispatch's acquired run slot. */
  readonly engine: TriggerEngine;
  /**
   * Returns `true` if `mod-triggers` or its owning `TriggerEngine` instance has been
   * disposed or reloaded since this dispatch began. Async `onPromptTrigger` callbacks
   * should check `isDisposed()` after awaiting hooks/IO and abort without running if `true`.
   */
  readonly isDisposed: () => boolean;
  /**
   * Transfer ownership of the already-acquired trigger run slot to a detached
   * async session/turn lifecycle so `mod-triggers` does not release it when
   * `onPromptTrigger` returns. Returns `true` if transferred, or `false` if this
   * dispatch's owning engine/generation was already disposed or reloaded.
   * Once transferred, the caller must release the slot once when the run ends
   * via `releaseSlot()` (strictly bound to this engine instance).
   */
  readonly transferSlotOwnership: () => boolean;
  /**
   * Idempotently release this dispatch's acquired trigger run slot at most once,
   * strictly on the owning `TriggerEngine` instance (no-op if disposed or reloaded).
   */
  readonly releaseSlot: () => void;
}

export function createTriggersModule(
  db: Database,
  onEngineReady?: (engine: TriggerEngine | null) => void,
  options?: TriggerEngineOptions & {
    readonly onPromptTrigger?: ((outcome: TriggerEvaluationOutcome, context: PromptTriggerDispatchContext) => Promise<void> | void) | undefined;
    readonly onStormCapped?: ((outcome: TriggerEvaluationOutcome) => void) | undefined;
    readonly onBusEvent?: ((env: EventEnvelope) => void) | undefined;
    readonly busCursorDb?: Database | undefined;
    readonly resolveProject?: ProjectResolver | undefined;
  },
): GoodVibesModule {
  let engine: TriggerEngine | null = null;
  let unsubBus: (() => void) | null = null;
  let disposed = false;
  let generation = 0;
  const dispatchPromptOutcomes = async (
    activeEngine: TriggerEngine,
    outcomes: readonly TriggerEvaluationOutcome[],
    gen: number,
  ): Promise<void> => {
    if (!options?.onPromptTrigger) return;
    const isContextDisposed = (): boolean => disposed || gen !== generation || activeEngine.isDisposed();
    for (const outcome of outcomes) {
      if (isContextDisposed()) return;
      if (outcome.rule.grantId) continue;
      if (!activeEngine.tryAcquireTriggerRunSlot()) {
        activeEngine.markFiringStormCapped(outcome.firingId);
        options.onStormCapped?.(outcome);
        continue;
      }
      let slotTransferred = false;
      let slotReleased = false;
      const releaseOnce = (): void => {
        if (slotReleased) return;
        slotReleased = true;
        if (isContextDisposed()) return;
        activeEngine.releaseTriggerRunSlot();
      };
      const dispatchCtx: PromptTriggerDispatchContext = {
        slotAcquired: true,
        generation: gen,
        engine: activeEngine,
        isDisposed: isContextDisposed,
        transferSlotOwnership: () => {
          if (slotReleased || isContextDisposed()) {
            releaseOnce();
            return false;
          }
          slotTransferred = true;
          return true;
        },
        releaseSlot: releaseOnce,
      };
      try {
        await Promise.resolve(options.onPromptTrigger(outcome, dispatchCtx));
      } catch {
        // Isolate callback errors; release slot in finally unless caller transferred ownership.
      } finally {
        if (!slotTransferred || isContextDisposed()) {
          releaseOnce();
        }
      }
    }
  };
  return defineModule({
    manifest: {
      id: 'mod-triggers',
      name: 'Event Triggers',
      version: '4.3.0',
      kind: 'tool-pack',
      description: 'Event-driven trigger rules with jsonpath/regex/jq extractors, stream watchers, and owner-confirmed action grants',
      capabilities: [
        'triggers.create',
        'triggers.list',
        'triggers.evaluate',
        'triggers.setGrant',
        'triggers.delete',
        'triggers.firings',
        'triggers.grants.register',
        'triggers.grants.list',
        'triggers.grants.revoke',
        'triggers.stream.create',
        'triggers.stream.push',
        'triggers.stream.flush',
        'triggers.stream.remove',
      ],
    },
    setup(ctx) {
      disposed = false;
      generation += 1;
      const gen = generation;
      unsubBus?.();
      unsubBus = setupTriggerBusSubscriber(ctx, options?.busCursorDb ?? db, options?.onBusEvent);
      engine?.dispose();
      engine = new TriggerEngine(db, options);
      const activeEngine = engine;
      const assertActive = (): TriggerEngine => {
        if (disposed || gen !== generation || !engine) {
          throw new Error('Triggers module disposed');
        }
        return activeEngine;
      };
      onEngineReady?.(activeEngine);
      ctx.registerRpc({
        method: 'triggers.create',
        riskClass: 'admin',
        description: 'Create an event trigger rule with optional extractor, rich operator, and pinned action grant',
        inputSchema: z.object({
          name: z.string().trim().min(1),
          projectId: z.string().trim().min(1).max(128).optional(),
          from: StartedFromSchema.optional(),
          eventType: z.string().trim().min(1),
          operator: z.enum(['contains', 'equals', 'changed', 'transition', 'gt', 'gte', 'lt', 'lte']).optional(),
          contains: z.string().optional(),
          targetValue: z.string().optional(),
          fromValue: z.string().optional(),
          extractor: extractorSchema.optional(),
          actionPrompt: z.string().trim().min(1),
          grantId: z.string().min(1).optional(),
          grantDigest: z.string().min(1).optional(),
          cooldownMs: z.number().int().nonnegative().optional(),
          maxPerHour: z.number().int().min(1).max(10_000).optional(),
        }).superRefine((val, ctxRefine) => {
          const op = val.operator ?? 'contains';
          if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
            const rawTarget = val.targetValue ?? val.contains;
            if (rawTarget === undefined || numericOf(rawTarget) === null) {
              ctxRefine.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['targetValue'],
                message: `Trigger operator "${op}" requires a finite numeric targetValue`,
              });
            }
          }
        }),
        handler: async ({ from, ...input }) => assertActive().create({
          ...input,
          projectId: projectAskedOrFrom(options?.resolveProject, input.projectId, from),
        }),
      });
      ctx.registerRpc({
        method: 'triggers.list',
        riskClass: 'read',
        description: 'List trigger rules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ triggers: assertActive().list() }),
      });
      ctx.registerRpc({
        method: 'triggers.evaluate',
        riskClass: 'exec',
        description: 'Evaluate an event against active trigger rules and optionally execute pinned action grants',
        inputSchema: z.object({
          eventType: z.string().min(1),
          payloadText: z.string().max(MAX_TRIGGER_PAYLOAD_CHARS),
          executeGrants: z.boolean().optional(),
          originSessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.executeGrants) {
            const outcomes = await eng.evaluateAndExecute(p.eventType, p.payloadText, Date.now(), p.originSessionId);
            await dispatchPromptOutcomes(eng, outcomes, gen);
            return { fired: outcomes.map((o) => o.rule), outcomes };
          }
          const outcomes = eng.evaluateDetailed(p.eventType, p.payloadText, Date.now(), p.originSessionId);
          await dispatchPromptOutcomes(eng, outcomes, gen);
          return { fired: outcomes.map((o) => o.rule), outcomes };
        },
      });
      ctx.registerRpc({
        method: 'triggers.setGrant',
        riskClass: 'admin',
        description: 'Attach an action grant to a trigger rule, or take it off with null',
        inputSchema: z.object({ id: z.string().min(1), grantId: z.string().trim().min(1).nullable() }),
        handler: async (p) => {
          const rule = assertActive().setGrant(p.id, p.grantId);
          if (!rule) throw new Error(`Trigger not found: ${p.id}`);
          return rule;
        },
      });
      ctx.registerRpc({
        method: 'triggers.delete',
        riskClass: 'admin',
        description: 'Delete a trigger rule',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: assertActive().delete(p.id) }),
      });
      ctx.registerRpc({
        method: 'triggers.firings',
        riskClass: 'read',
        description: 'List recent trigger firings and grant execution statuses',
        inputSchema: z.object({
          triggerId: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(500).optional(),
        }).optional(),
        handler: async (p) => ({ firings: assertActive().listFirings(p?.triggerId, p?.limit) }),
      });
      ctx.registerRpc({
        method: 'triggers.grants.register',
        riskClass: 'admin',
        description: 'Register an immutable owner-confirmed action grant',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(80),
          description: z.string().trim().min(1).max(500),
          command: z.string().trim().min(1).max(256),
          args: z.array(z.string().max(8192)).max(128).optional(),
          cwd: z.string().trim().min(1).optional(),
          confirmedBy: z.string().trim().min(1).max(128),
        }),
        handler: async (p) => redactActionGrant(assertActive().registerGrant(p), options?.getExtraSecrets?.()),
      });
      ctx.registerRpc({
        method: 'triggers.grants.list',
        riskClass: 'read',
        description: 'List registered trigger action grants',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ grants: assertActive().listGrants() }),
      });
      ctx.registerRpc({
        method: 'triggers.grants.revoke',
        riskClass: 'admin',
        description: 'Revoke a trigger action grant',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ revoked: assertActive().revokeGrant(p.id) }),
      });
      ctx.registerRpc({
        method: 'triggers.stream.create',
        riskClass: 'admin',
        description: 'Create an incremental line-stream watcher feeding trigger evaluation',
        inputSchema: z.object({
          id: z.string().min(1).max(80).optional(),
          eventType: z.string().trim().min(1),
          matchPattern: z.string().max(256).optional(),
          excludePattern: z.string().max(256).optional(),
          dedupTtlMs: z.number().int().min(0).max(86_400_000).optional(),
          maxQueue: z.number().int().min(1).max(10_000).optional(),
        }),
        handler: async (p) => assertActive().createStreamWatcher(p),
      });
      ctx.registerRpc({
        method: 'triggers.stream.push',
        riskClass: 'exec',
        description: 'Push a text chunk into a stream watcher and evaluate matching triggers',
        inputSchema: z.object({
          id: z.string().min(1),
          chunk: z.string().max(1_048_576),
          executeGrants: z.boolean().optional(),
          originSessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.executeGrants) {
            const res = await eng.pushStreamChunkAndExecute(p.id, p.chunk, Date.now(), p.originSessionId);
            await dispatchPromptOutcomes(eng, res.outcomes, gen);
            return res;
          }
          const res = eng.pushStreamChunk(p.id, p.chunk, Date.now(), p.originSessionId);
          await dispatchPromptOutcomes(eng, res.outcomes, gen);
          return res;
        },
      });
      ctx.registerRpc({
        method: 'triggers.stream.flush',
        riskClass: 'exec',
        description: 'Flush buffered lines from a stream watcher',
        inputSchema: z.object({
          id: z.string().min(1),
          finish: z.boolean().optional(),
          executeGrants: z.boolean().optional(),
          originSessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.executeGrants) {
            const res = await eng.flushStreamWatcherAndExecute(p.id, p.finish ?? false, Date.now(), p.originSessionId);
            await dispatchPromptOutcomes(eng, res.outcomes, gen);
            return res;
          }
          const res = eng.flushStreamWatcher(p.id, p.finish ?? false, Date.now(), p.originSessionId);
          await dispatchPromptOutcomes(eng, res.outcomes, gen);
          return res;
        },
      });
      ctx.registerRpc({
        method: 'triggers.stream.remove',
        riskClass: 'admin',
        description: 'Remove a stream watcher',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: assertActive().removeStreamWatcher(p.id) }),
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      unsubBus?.();
      unsubBus = null;
      engine?.dispose();
      engine = null;
      onEngineReady?.(null);
    },
  });
}
