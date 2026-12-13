import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  extractValue,
  looksLikeJsonPayload,
  matchesCondition,
  MAX_TRIGGER_PAYLOAD_CHARS,
  numericOf,
  observationHash,
  redactPayloadForExtraction,
  stableText,
  storedObservation,
  toObservation,
  validateExtractorSpec,
  type ExtractorSpec,
  type TriggerObservation,
  type TriggerRuleOperator,
  type TriggerValue,
} from './extract.ts';
import {
  createActionGrant,
  executeActionGrant,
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
  readonly status: 'pending' | 'fired' | 'grant_executed' | 'grant_refused' | 'grant_failed';
  readonly detail?: string | undefined;
  readonly firedAt: number;
}

export interface TriggerEvaluationOutcome {
  readonly rule: TriggerRule;
  readonly observation: TriggerObservation;
  readonly firingId: string;
  readonly grantResult?: GrantExecutionResult | undefined;
}

interface TriggerDbRow {
  readonly id: string;
  readonly name: string;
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
  private readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
  private disposed = false;

  constructor(
    private readonly db: Database,
    options?: {
      readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
    },
  ) {
    this.isNeverRun = options?.isNeverRun;
    this.ensureSchema();
  }

  private ensureSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_triggers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        event_type TEXT NOT NULL,
        operator TEXT NOT NULL DEFAULT 'contains',
        contains TEXT,
        target_value TEXT,
        from_value TEXT,
        extractor_json TEXT,
        action_prompt TEXT NOT NULL,
        grant_id TEXT,
        grant_digest TEXT,
        grant_approved_action_json TEXT,
        cooldown_ms INTEGER NOT NULL DEFAULT 0,
        max_per_hour INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_fired_at INTEGER,
        last_observation_json TEXT
      );
      CREATE TABLE IF NOT EXISTS mod_trigger_grants (
        id TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        command TEXT NOT NULL,
        args_json TEXT NOT NULL,
        cwd TEXT,
        created_at INTEGER NOT NULL,
        confirmed_at INTEGER NOT NULL,
        confirmed_by TEXT NOT NULL,
        digest TEXT NOT NULL,
        approved_action_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_trigger_firings (
        id TEXT PRIMARY KEY,
        trigger_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        observation_hash TEXT NOT NULL,
        observation_sample TEXT NOT NULL,
        grant_id TEXT,
        status TEXT NOT NULL,
        detail TEXT,
        fired_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_trigger_firings_trig ON mod_trigger_firings(trigger_id, fired_at);
    `);

    const cols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_triggers)').all().map((c) => c.name),
    );
    const additions: readonly [string, string][] = [
      ['operator', "TEXT NOT NULL DEFAULT 'contains'"],
      ['target_value', 'TEXT'],
      ['from_value', 'TEXT'],
      ['extractor_json', 'TEXT'],
      ['grant_id', 'TEXT'],
      ['grant_digest', 'TEXT'],
      ['grant_approved_action_json', 'TEXT'],
      ['max_per_hour', 'INTEGER'],
      ['last_observation_json', 'TEXT'],
    ];
    for (const [col, def] of additions) {
      if (!cols.has(col)) {
        this.db.exec(`ALTER TABLE mod_triggers ADD COLUMN ${col} ${def}`);
      }
    }

    // Recover orphaned pending firings from a prior crashed/restarted process
    this.db.query(`
      UPDATE mod_trigger_firings
      SET status = 'grant_failed', detail = COALESCE(detail, 'Daemon restarted while action grant was pending')
      WHERE status = 'pending'
    `).run();
  }

  // ---- Action Grants ----

  registerGrant(input: RegisterGrantInput): TriggerActionGrant {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
    const previous = this.getGrant(input.id.trim());
    const grant = createActionGrant(input, previous);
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
    const result: TriggerActionGrant[] = [];
    for (const r of rows) {
      const g = this.getGrant(r.id);
      if (g) result.push(g);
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
    return executeActionGrant(grant, pinnedDigest, {
      pinnedAction,
      isNeverRun: this.isNeverRun,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  // ---- Trigger Rules ----

  create(input: {
    readonly name: string;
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
    const name = redactLocalText(input.name.trim());
    const eventType = input.eventType.trim();
    const actionPrompt = redactLocalText(input.actionPrompt.trim());
    const operator: TriggerRuleOperator = input.operator ?? 'contains';
    const rawTarget = input.targetValue ?? input.contains;
    const targetValue = rawTarget !== undefined ? redactLocalText(rawTarget) : undefined;
    const fromValue = input.fromValue !== undefined ? redactLocalText(input.fromValue) : undefined;
    if (!name || !eventType || !actionPrompt) {
      throw new Error('Trigger name, eventType, and actionPrompt cannot be empty');
    }
    if (input.extractor) {
      validateExtractorSpec(input.extractor);
    }

    let grantId: string | undefined;
    let grantDigest: string | undefined;
    let grantApprovedAction: TriggerApprovedAction | undefined;
    if (input.grantId !== undefined) {
      const grant = this.getGrant(input.grantId);
      const pin = input.grantDigest ?? grant?.digest ?? '';
      const verified = verifyActionGrant(grant, pin);
      if (!verified.ok) {
        throw new Error(verified.reason);
      }
      grantId = verified.grant.id;
      grantDigest = verified.grant.digest;
      grantApprovedAction = verified.grant.approvedAction;
    }

    const id = `trig_${randomUUID().slice(0, 10)}`;
    const cooldownMs = Math.max(0, input.cooldownMs ?? 0);
    const maxPerHour = input.maxPerHour !== undefined ? Math.max(1, Math.min(Math.floor(input.maxPerHour), 10_000)) : undefined;

    this.db.query(`
      INSERT INTO mod_triggers
      (id, name, event_type, operator, contains, target_value, from_value, extractor_json, action_prompt, grant_id, grant_digest, grant_approved_action_json, cooldown_ms, max_per_hour, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(
      id,
      name,
      eventType,
      operator,
      targetValue ?? null,
      targetValue ?? null,
      fromValue ?? null,
      input.extractor ? JSON.stringify(input.extractor) : null,
      actionPrompt,
      grantId ?? null,
      grantDigest ?? null,
      grantApprovedAction ? JSON.stringify(grantApprovedAction) : null,
      cooldownMs,
      maxPerHour ?? null,
    );

    return {
      id,
      name,
      eventType,
      operator,
      ...(targetValue !== undefined ? { contains: targetValue, targetValue } : {}),
      ...(fromValue !== undefined ? { fromValue } : {}),
      ...(input.extractor ? { extractor: input.extractor } : {}),
      actionPrompt,
      ...(grantId !== undefined ? { grantId, grantDigest, grantApprovedAction } : {}),
      cooldownMs,
      ...(maxPerHour !== undefined ? { maxPerHour } : {}),
      enabled: true,
    };
  }

  list(): TriggerRule[] {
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

  delete(id: string): boolean {
    if (this.disposed) throw new Error('TriggerEngine is disposed');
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
    return rows.map((r) => ({
      id: r.id,
      triggerId: r.trigger_id,
      eventType: r.event_type,
      observationHash: r.observation_hash,
      observationSample: r.observation_sample,
      ...(r.grant_id !== null ? { grantId: r.grant_id } : {}),
      status: r.status as TriggerFiringRecord['status'],
      ...(r.detail !== null ? { detail: r.detail } : {}),
      firedAt: r.fired_at,
    }));
  }

  private countFiringsInLastHour(triggerId: string, now: number): number {
    const row = this.db.query<{ cnt: number }, [string, number]>(
      'SELECT COUNT(*) AS cnt FROM mod_trigger_firings WHERE trigger_id = ? AND fired_at >= ?',
    ).get(triggerId, now - 3_600_000);
    return row?.cnt ?? 0;
  }

  private redactObservationForStorage(obs: TriggerObservation): TriggerObservation {
    const redactedValue = redactValue(obs.value, 'local') as TriggerObservation['value'];
    const rawStable = stableText(redactedValue);
    const redactedText = redactLocalText(rawStable);
    const safeValue: TriggerObservation['value'] = redactedText !== rawStable ? redactedText : redactedValue;
    return storedObservation({
      at: obs.at,
      value: safeValue,
      text: redactedText,
      numeric: numericOf(safeValue),
      hash: observationHash(obs),
      ...(obs.truncated !== undefined ? { truncated: obs.truncated } : {}),
    });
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
    const stored = this.redactObservationForStorage(obs);
    const safeDetail = detail !== undefined ? redactLocalText(detail) : null;
    this.db.query(`
      INSERT INTO mod_trigger_firings
      (id, trigger_id, event_type, observation_hash, observation_sample, grant_id, status, detail, fired_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, triggerId, eventType, stored.hash, stored.text, grantId ?? null, status, safeDetail, now);
    // Keep firings table bounded (latest 2000 rows), preserving all firings inside the active 1-hour rate-limit window
    this.db.query(`
      DELETE FROM mod_trigger_firings
      WHERE fired_at < ?
        AND id NOT IN (SELECT id FROM mod_trigger_firings ORDER BY fired_at DESC, rowid DESC LIMIT 2000)
    `).run(now - 3_600_000);
    return id;
  }

  private updateFiringStatus(
    firingId: string,
    status: TriggerFiringRecord['status'],
    detail?: string,
  ): void {
    if (this.disposed) return;
    const safeDetail = detail !== undefined ? redactLocalText(detail) : null;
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

  private evaluateInternal(
    eventType: string,
    payloadText: string,
    now: number,
    reservePendingForGrants: boolean,
  ): Array<{
    readonly rule: TriggerRule;
    readonly observation: TriggerObservation;
    readonly firingId: string;
  }> {
    if (this.disposed) return [];
    const runAtomic = this.db.transaction(() => {
      const matches: Array<{
        readonly rule: TriggerRule;
        readonly observation: TriggerObservation;
        readonly firingId: string;
      }> = [];
      let cachedSafePayload: string | undefined;
      const getSafePayload = (): string => {
        if (cachedSafePayload === undefined) {
          cachedSafePayload = redactPayloadForExtraction(payloadText);
        }
        return cachedSafePayload;
      };
      const evalPayload = payloadText.length > MAX_TRIGGER_PAYLOAD_CHARS
        ? (looksLikeJsonPayload(payloadText)
          ? '[OVERSIZED_JSON_REDACTED]'
          : payloadText.slice(0, MAX_TRIGGER_PAYLOAD_CHARS))
        : payloadText;
      for (const rule of this.list()) {
        if (!rule.enabled) continue;
        if (rule.eventType !== '*' && rule.eventType !== eventType) continue;

        let extracted: TriggerValue;
        try {
          extracted = extractValue(evalPayload, rule.extractor);
        } catch {
          continue;
        }
        const obs = toObservation(extracted, now);
        let safeExtracted: TriggerValue;
        try {
          safeExtracted = extractValue(getSafePayload(), rule.extractor);
        } catch {
          safeExtracted = null;
        }
        const safeObs = toObservation(safeExtracted, now);
        const safeCompact = this.redactObservationForStorage({
          ...safeObs,
          hash: observationHash(obs),
        });

        const matched = matchesCondition({
          operator: rule.operator,
          current: obs,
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
          reservePendingForGrants && rule.grantId ? 'pending' : 'fired';
        const firingId = this.recordFiring(
          rule.id,
          eventType,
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

  evaluateDetailed(eventType: string, payloadText: string, now = Date.now()): TriggerEvaluationOutcome[] {
    return this.evaluateInternal(eventType, payloadText, now, false);
  }

  evaluate(eventType: string, payloadText: string, now = Date.now()): TriggerRule[] {
    return this.evaluateDetailed(eventType, payloadText, now).map((m) => m.rule);
  }

  async evaluateAndExecute(
    eventType: string,
    payloadText: string,
    now = Date.now(),
  ): Promise<TriggerEvaluationOutcome[]> {
    if (this.disposed) return [];
    const matched = this.evaluateInternal(eventType, payloadText, now, true);
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const m of matched) {
      if (this.disposed) break;
      if (m.rule.grantId) {
        try {
          const res = await this.executeGrant(m.rule.grantId, m.rule.grantDigest ?? '', undefined, m.rule.grantApprovedAction);
          if (this.disposed) break;
          const status: TriggerFiringRecord['status'] = res.ok
            ? 'grant_executed'
            : res.refused
              ? 'grant_refused'
              : 'grant_failed';
          const safeStderr = redactLocalText(res.stderr).slice(0, 200);
          const detail = res.error ?? (res.ok ? `exit=${res.exitCode}` : `exit=${res.exitCode}: ${safeStderr}`);
          this.updateFiringStatus(m.firingId, status, detail);
          outcomes.push({ rule: m.rule, observation: m.observation, firingId: m.firingId, grantResult: res });
        } catch (err) {
          if (this.disposed) break;
          const errMsg = redactLocalText(err instanceof Error ? err.message : String(err));
          this.updateFiringStatus(m.firingId, 'grant_failed', errMsg.slice(0, 240));
          outcomes.push({
            rule: m.rule,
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
        }
      } else {
        outcomes.push({ rule: m.rule, observation: m.observation, firingId: m.firingId });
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
    const proc = new StreamLineProcessor({ ...config, id });
    this.streamWatchers.set(id, proc);
    return { id, eventType: proc.eventType };
  }

  pushStreamChunk(id: string, chunk: string, now = Date.now()): {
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
    const events = proc.push(chunk, now);
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      outcomes.push(...this.evaluateDetailed(ev.eventType, ev.line, ev.at));
    }
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats: proc.stats() };
  }

  async pushStreamChunkAndExecute(id: string, chunk: string, now = Date.now()): Promise<{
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
    const events = proc.push(chunk, now);
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      if (this.disposed) break;
      outcomes.push(...(await this.evaluateAndExecute(ev.eventType, ev.line, ev.at)));
    }
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats: proc.stats() };
  }

  flushStreamWatcher(id: string, finish = false, now = Date.now()): {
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
    const events = finish ? proc.finish(now) : proc.flush();
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      outcomes.push(...this.evaluateDetailed(ev.eventType, ev.line, ev.at));
    }
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats: proc.stats() };
  }

  async flushStreamWatcherAndExecute(id: string, finish = false, now = Date.now()): Promise<{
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
    const events = finish ? proc.finish(now) : proc.flush();
    const outcomes: TriggerEvaluationOutcome[] = [];
    for (const ev of events) {
      if (this.disposed) break;
      outcomes.push(...(await this.evaluateAndExecute(ev.eventType, ev.line, ev.at)));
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
    this.clearStreamWatchers();
  }
}

const extractorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('raw') }),
  z.object({ kind: z.literal('jsonpath'), path: z.string().min(1).max(256) }),
  z.object({ kind: z.literal('regex'), pattern: z.string().min(1).max(256), group: z.number().int().min(0).max(20).optional() }),
  z.object({ kind: z.literal('jq'), expr: z.string().min(1).max(512) }),
]);

export function createTriggersModule(
  db: Database,
  onEngineReady?: (engine: TriggerEngine | null) => void,
  options?: {
    readonly isNeverRun?: ((command: string, workspaceRoot?: string) => string | undefined) | undefined;
    readonly onPromptTrigger?: ((outcome: TriggerEvaluationOutcome) => Promise<void> | void) | undefined;
  },
): GoodVibesModule {
  let engine: TriggerEngine | null = null;
  let disposed = false;
  let generation = 0;
  const dispatchPromptOutcomes = async (
    outcomes: readonly TriggerEvaluationOutcome[],
    gen: number,
  ): Promise<void> => {
    if (!options?.onPromptTrigger) return;
    for (const outcome of outcomes) {
      if (disposed || gen !== generation) return;
      if (outcome.rule.grantId) continue;
      await Promise.resolve(options.onPromptTrigger(outcome)).catch(() => {});
    }
  };
  return defineModule({
    manifest: {
      id: 'mod-triggers',
      name: 'Event Triggers',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Event-driven trigger rules with jsonpath/regex/jq extractors, stream watchers, and owner-confirmed action grants',
      capabilities: [
        'triggers.create',
        'triggers.list',
        'triggers.evaluate',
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
        }),
        handler: async (p) => assertActive().create(p),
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
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.executeGrants) {
            const outcomes = await eng.evaluateAndExecute(p.eventType, p.payloadText);
            await dispatchPromptOutcomes(outcomes, gen);
            return { fired: outcomes.map((o) => o.rule), outcomes };
          }
          const outcomes = eng.evaluateDetailed(p.eventType, p.payloadText);
          await dispatchPromptOutcomes(outcomes, gen);
          return { fired: outcomes.map((o) => o.rule), outcomes };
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
          cwd: z.string().min(1).optional(),
          confirmedBy: z.string().trim().min(1).max(128),
        }),
        handler: async (p) => assertActive().registerGrant(p),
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
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.executeGrants) {
            const res = await eng.pushStreamChunkAndExecute(p.id, p.chunk);
            await dispatchPromptOutcomes(res.outcomes, gen);
            return res;
          }
          const res = eng.pushStreamChunk(p.id, p.chunk);
          await dispatchPromptOutcomes(res.outcomes, gen);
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
        }),
        handler: async (p) => {
          const eng = assertActive();
          if (p.executeGrants) {
            const res = await eng.flushStreamWatcherAndExecute(p.id, p.finish ?? false);
            await dispatchPromptOutcomes(res.outcomes, gen);
            return res;
          }
          const res = eng.flushStreamWatcher(p.id, p.finish ?? false);
          await dispatchPromptOutcomes(res.outcomes, gen);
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
      engine?.dispose();
      engine = null;
      onEngineReady?.(null);
    },
  });
}
