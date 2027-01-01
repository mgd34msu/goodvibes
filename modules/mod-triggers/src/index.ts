import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  defineModule,
  firstChars,
  lastChars,
  projectAskedOrFrom,
  StartedFromSchema,
  type EventEnvelope,
  type GoodVibesModule,
  type ListedTrigger,
  type ProjectResolver,
  type TriggerFiring,
} from '@goodvibes/contracts';
import { onceAfterImport, runSchemaMigrations, RunPlaces, type LeavePlace } from '@goodvibes/kernel';
import { doAtOnce, doInSteps, Pace } from '@goodvibes/sandbox';
import { triggersTool, type TriggersForAgent } from './agent-tool.ts';
import { setupTriggerBusSubscriber } from './bus-subscriber.ts';
import { MOD_TRIGGERS_MIGRATIONS } from './migrations.ts';
import {
  EventPayload, extracting, matchesCondition, numericOf, storedObservation, toObservation, validateExtractorSpec,
  type ExtractorSpec, type TriggerObservation, type TriggerRuleOperator,
} from './extract.ts';
import {
  createActionGrant,
  executeActionGrant,
  verifyActionGrant,
  type GrantExecutionResult,
  type NeverRunCheck,
  type RegisterGrantInput,
  type TriggerActionGrant,
  type TriggerApprovedAction,
} from './grants.ts';
import {
  shownLine,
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

export interface TriggerFiringRecord extends TriggerFiring {
  readonly triggerId: string;
  readonly observationHash: string;
  readonly status: TriggerFiringStatus;
}

/**
 * It waits for a free place, its command runs (`pending`), its chat has begun (`fired`), or it did not come to that
 * (`not_run`). `stopped` is a command that was ended before its end. Up to 4.4.0 those for which there was no place were
 * left out, as `storm_capped`.
 */
export type TriggerFiringStatus =
  | 'waiting' | 'pending' | 'fired' | 'not_run' | 'stopped' | 'grant_executed' | 'grant_refused' | 'grant_failed' | 'storm_capped';

/** Where an event came from. It is kept with what waits, which may begin only after a restart. */
export interface TriggerSource {
  /** What it was about, for the person who reads the history: the chat it came from, or the file. */
  readonly about?: string | undefined;
  /** The project of the event, for rules that belong to none. */
  readonly projectId?: string | undefined;
  /** The watcher that saw a change, and what changed. */
  readonly watcher?: { readonly id: string; readonly path: string } | undefined;
}

/** A chat that a trigger begins. Its place is given back when what `onPromptTrigger` answered settles. */
export interface TriggeredChat {
  readonly rule: TriggerRule;
  readonly firingId: string;
  readonly source: TriggerSource;
  /** Triggers were turned off or GoodVibes ends, so that it may not begin any more. */
  readonly isOver: () => boolean;
  /** To be called when it has begun. One that has not is begun after the next start. */
  readonly hasBegun: () => void;
}

export interface TriggerEvaluationOutcome {
  readonly rule: TriggerRule;
  readonly observation: TriggerObservation;
  readonly firingId: string;
  readonly grantResult?: GrantExecutionResult | undefined;
}

interface StreamOptions {
  readonly now?: number | undefined;
  readonly originSessionId?: string | undefined;
  readonly executeGrants?: boolean | undefined;
}

interface StreamAnswer {
  readonly events: readonly StreamLineEvent[];
  readonly fired: readonly TriggerRule[];
  readonly outcomes: readonly TriggerEvaluationOutcome[];
  readonly stats: StreamProcessorStats;
}

export interface TriggerOriginSessionRecord {
  readonly sessionId: string;
  readonly triggerId?: string | undefined;
  readonly parentSessionId?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface TriggerEngineOptions {
  readonly isNeverRun?: NeverRunCheck | undefined;
  readonly defaultCwd?: string | (() => string | undefined) | undefined;
  readonly projectFolder?: ((projectId: string) => string | undefined) | undefined;
  /** What the commands have as `/tmp`, see `sessionFolder`. */
  readonly commandFolder?: (() => string | undefined) | undefined;
  readonly maxConcurrentTriggerRuns?: number | undefined;
  readonly originSessionTtlMs?: number | undefined;
  readonly useBubblewrap?: boolean | undefined;
  readonly boundary?: 'required' | 'host-allowed' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  /** Begins the chat of a trigger that has no command. */
  readonly onPromptTrigger?: ((chat: TriggeredChat) => Promise<void> | void) | undefined;
  /** A command of a trigger failed or was refused, or its chat could not begin. `why` is what its history says. */
  readonly onFailed?: ((firingId: string, rule: TriggerRule, why: string) => void) | undefined;
  /** GoodVibes ends, and what waits goes on after its next start. */
  readonly isEnding?: (() => boolean) | undefined;
}

const SWITCHED_OFF = 'The triggers were switched off meanwhile, or GoodVibes stopped.';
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
  readonly source_json: string | null;
}

/** Something that fired and has no place yet. */
interface WaitingFiring {
  readonly triggerId: string;
  /** Takes it out of the line. */
  readonly leave: () => void;
}

/** A command that runs for a trigger. */
interface RunningCommand {
  readonly triggerId: string;
  readonly startedAt: number;
  /** `why` goes into the history. */
  readonly stop: (why?: string) => void;
}

const TRIGGERS_OFF = 'Not run: triggers were turned off before its turn came';
const TRIGGER_GONE = 'Not run: the trigger was deleted before its turn came';
const FROM_BACKUP = 'Not run: it waited when the backup was made, and it may have run since';
const TAKEN_OUT = 'Not run: it was taken out while it waited';
const GOODVIBES_ENDED = 'GoodVibes ended while it ran';
const TRIGGERS_OFF_MEANWHILE = 'Triggers were turned off while it ran';
const TRIGGER_GONE_MEANWHILE = 'The trigger was deleted while it ran';

/** How much of what a command wrote stays in the history. */
const KEPT_OUTPUT_CHARS = 4_000;

/** How a command ended, with the end of what it wrote, where the reason of a failure stands. */
function endOfCommand(how: string | undefined, { stdout, stderr }: GrantExecutionResult): string | undefined {
  const written = [stdout, stderr].map((text) => text.trim()).filter(Boolean).join('\n');
  const end = lastChars(written, KEPT_OUTPUT_CHARS);
  return [how, end.length < written.length ? `…${end}` : end].filter(Boolean).join('\n') || undefined;
}

interface OriginSessionDbRow {
  readonly session_id: string;
  readonly trigger_id: string | null;
  readonly parent_session_id: string | null;
  readonly created_at: number;
  readonly expires_at: number;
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
  private readonly isNeverRun?: NeverRunCheck | undefined;
  private readonly defaultCwd?: string | (() => string | undefined) | undefined;
  private readonly projectFolder?: ((projectId: string) => string | undefined) | undefined;
  private readonly commandFolder?: (() => string | undefined) | undefined;
  private readonly useBubblewrap?: boolean | undefined;
  private readonly boundary?: 'required' | 'host-allowed' | undefined;
  private readonly isolateNetwork?: boolean | undefined;
  private readonly onPromptTrigger: TriggerEngineOptions['onPromptTrigger'];
  private readonly onFailed: TriggerEngineOptions['onFailed'];
  private readonly isEnding: (() => boolean) | undefined;
  private readonly originSessionTtlMs: number;
  private readonly places: RunPlaces;
  /** What waits for a place, by the id of its firing. */
  private readonly waiting = new Map<string, WaitingFiring>();
  /** The commands that run, by the id of their firing. */
  private readonly running = new Map<string, RunningCommand>();
  /** What waited when GoodVibes ended, until it goes on. */
  private leftWaiting: ReadonlyArray<Pick<FiringDbRow, 'id' | 'trigger_id' | 'source_json'>>;
  /** The event that came last, once it was compared. */
  private lastEvent: Promise<unknown> = Promise.resolve();
  /** Thousands may come at the same moment, as from a watched folder. */
  private readonly pace = new Pace();
  private disposed = false;
  /** Called when a trigger or a command for triggers comes, changes or goes, and when a trigger does something. */
  onListChanged: (() => void) | undefined;

  constructor(
    private readonly db: Database,
    options?: TriggerEngineOptions,
  ) {
    this.isNeverRun = options?.isNeverRun;
    this.defaultCwd = options?.defaultCwd;
    this.projectFolder = options?.projectFolder;
    this.commandFolder = options?.commandFolder;
    this.useBubblewrap = options?.useBubblewrap;
    this.boundary = options?.boundary;
    this.isolateNetwork = options?.isolateNetwork;
    this.onPromptTrigger = options?.onPromptTrigger;
    this.onFailed = options?.onFailed;
    this.isEnding = options?.isEnding;
    const rawCap = options?.maxConcurrentTriggerRuns ?? DEFAULT_MAX_CONCURRENT_TRIGGER_RUNS;
    this.places = new RunPlaces(Math.max(
      1,
      Math.min(MAX_CONCURRENT_TRIGGER_RUNS_LIMIT, Math.floor(Number.isFinite(rawCap) ? rawCap : DEFAULT_MAX_CONCURRENT_TRIGGER_RUNS)),
    ));
    const rawTtl = options?.originSessionTtlMs ?? DEFAULT_ORIGIN_SESSION_TTL_MS;
    this.originSessionTtlMs = Math.max(
      1_000,
      Math.min(30 * 86_400_000, Math.floor(Number.isFinite(rawTtl) ? rawTtl : DEFAULT_ORIGIN_SESSION_TTL_MS)),
    );
    this.ensureSchema();
    this.leftWaiting = this.db.query<Pick<FiringDbRow, 'id' | 'trigger_id' | 'source_json'>, []>(
      "SELECT id, trigger_id, source_json FROM mod_trigger_firings WHERE status = 'waiting' ORDER BY fired_at, rowid",
    ).all();
  }

  private ensureSchema(): void {
    runSchemaMigrations(this.db, 'mod-triggers', MOD_TRIGGERS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });

    // Recover orphaned pending firings from a prior crashed/restarted process
    this.db.query(`
      UPDATE mod_trigger_firings
      SET status = 'stopped', detail = COALESCE(detail, ?)
      WHERE status = 'pending'
    `).run(GOODVIBES_ENDED);
    onceAfterImport(this.db, 'triggers', () => this.leaveOutStored(FROM_BACKUP));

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
    if (this.disposed) throw new Error(SWITCHED_OFF);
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

  // ---- What Has Fired, and Waits for a Place or Runs ----

  private isOver(): boolean {
    return this.disposed || this.isEnding?.() === true;
  }

  /** Begins what has fired once there is a place for it. The answer is what its command did, for a chat it comes at once. */
  private setOff({ firingId, rule }: Pick<TriggerEvaluationOutcome, 'firingId' | 'rule'>, source: TriggerSource): Promise<GrantExecutionResult | undefined> {
    return new Promise((resolve) => {
      const hasToWait = this.places.mustWait();
      const leaveLine = this.places.enter((leave) => {
        const hasWaited = this.waiting.delete(firingId);
        if (this.isOver()) {
          leave();
          resolve(undefined);
          return;
        }
        // While it waited, the trigger may have been given another command.
        const now = hasWaited ? this.listRaw().find(({ id }) => id === rule.id) : rule;
        if (now?.grantId) {
          void this.runCommand(now, firingId, source, leave).then(resolve);
          return;
        }
        resolve(undefined);
        if (now) {
          void this.runChat(now, firingId, source, leave);
        } else {
          this.updateFiringStatus(firingId, 'not_run', TRIGGER_GONE);
          leave();
        }
      });
      if (hasToWait) this.waiting.set(firingId, { triggerId: rule.id, leave: () => { leaveLine(); resolve(undefined); } });
      if (!rule.grantId) resolve(undefined);
    });
  }

  private async runChat(rule: TriggerRule, firingId: string, source: TriggerSource, leave: LeavePlace): Promise<void> {
    let isBegun = false;
    const hasBegun = (): void => {
      if (isBegun || this.isOver()) return;
      isBegun = true;
      this.updateFiringStatus(firingId, 'fired');
    };
    try {
      await this.onPromptTrigger?.({ rule, firingId, source, isOver: () => this.isOver(), hasBegun });
      hasBegun();
    } catch (err) {
      if (!isBegun && !this.isOver()) {
        const why = err instanceof Error ? err.message : String(err);
        this.updateFiringStatus(firingId, 'not_run', firstChars(why, 240));
        this.onFailed?.(firingId, rule, why);
      }
    } finally {
      leave();
    }
  }

  private async runCommand(rule: TriggerRule, firingId: string, { projectId }: TriggerSource, leave: LeavePlace): Promise<GrantExecutionResult | undefined> {
    const project = rule.projectId ?? projectId;
    const stopping = new AbortController();
    let whyStopped: string | undefined;
    this.running.set(firingId, {
      triggerId: rule.id,
      startedAt: Date.now(),
      stop: (why) => {
        if (!stopping.signal.aborted) whyStopped = why;
        stopping.abort();
      },
    });
    let status: TriggerFiringStatus = 'grant_failed';
    let detail: string | undefined;
    try {
      this.updateFiringStatus(firingId, 'pending');
      const res = await this.executeGrant(rule.grantId ?? '', rule.grantDigest ?? '', rule.grantApprovedAction, {
        requirePinnedAction: true,
        cwd: project === undefined ? undefined : this.projectFolder?.(project),
        signal: stopping.signal,
      });
      status = res.ok ? 'grant_executed' : res.refused ? 'grant_refused' : stopping.signal.aborted ? 'stopped' : 'grant_failed';
      detail = res.refused
        ? res.error
        : endOfCommand(res.ok ? undefined : status === 'stopped' ? whyStopped : res.error ?? `Exit code ${res.exitCode}`, res);
      return res;
    } catch (err) {
      detail = err instanceof Error ? err.message : String(err);
      return { ok: false, refused: false, exitCode: -1, stdout: '', stderr: detail, error: detail };
    } finally {
      this.running.delete(firingId);
      this.updateFiringStatus(firingId, status, detail);
      if ((status === 'grant_failed' || status === 'grant_refused') && !this.isOver()) this.onFailed?.(firingId, rule, detail ?? '');
      leave();
    }
  }

  /** Ends a command that runs for a trigger. False when it is over already. */
  stopRunning(firingId: string): boolean {
    const command = this.running.get(firingId);
    command?.stop();
    return command !== undefined;
  }

  /** Takes out what waits for a trigger, and says how many that were. */
  takeOutWaiting(triggerId: string, note = TAKEN_OUT): number {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    this.leftWaiting = this.leftWaiting.filter(({ trigger_id: id }) => id !== triggerId);
    for (const [firingId, waiting] of [...this.waiting]) {
      if (waiting.triggerId !== triggerId) continue;
      this.waiting.delete(firingId);
      waiting.leave();
    }
    const { changes } = this.db.query("UPDATE mod_trigger_firings SET status = 'not_run', detail = ? WHERE status = 'waiting' AND trigger_id = ?").run(note, triggerId);
    if (changes > 0) this.onListChanged?.();
    return changes;
  }

  /** Begins what waited when GoodVibes ended. */
  goOnWaiting(): void {
    if (this.isOver()) return;
    const rules = new Map(this.listRaw().map((rule) => [rule.id, rule]));
    const { leftWaiting } = this;
    this.leftWaiting = [];
    for (const { id, trigger_id: triggerId, source_json: source } of leftWaiting) {
      const rule = rules.get(triggerId);
      if (rule) void this.setOff({ rule, firingId: id }, safeParseJson<TriggerSource>(source) ?? {});
      else this.updateFiringStatus(id, 'not_run', TRIGGER_GONE);
    }
  }

  private leaveOutStored(note: string): void {
    this.db.query("UPDATE mod_trigger_firings SET status = 'not_run', detail = ? WHERE status = 'waiting'").run(note);
  }

  // ---- Action Grants ----

  registerGrant(input: RegisterGrantInput): TriggerActionGrant {
    if (this.disposed) throw new Error(SWITCHED_OFF);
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
    this.onListChanged?.();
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
    if (this.disposed) throw new Error(SWITCHED_OFF);
    const isRevoked = this.db.query('DELETE FROM mod_trigger_grants WHERE id = ?').run(id).changes > 0;
    if (isRevoked) this.onListChanged?.();
    return isRevoked;
  }

  async executeGrant(
    grantId: string,
    pinnedDigest: string,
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
        stderr: SWITCHED_OFF,
        error: SWITCHED_OFF,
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
        sessionFolder: this.commandFolder?.(),
        ...(this.useBubblewrap !== undefined ? { useBubblewrap: this.useBubblewrap } : {}),
        ...(this.boundary !== undefined ? { boundary: this.boundary } : {}),
        ...(this.isolateNetwork !== undefined ? { isolateNetwork: this.isolateNetwork } : {}),
        signal: controller.signal,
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
    if (this.disposed) throw new Error(SWITCHED_OFF);
    const name = input.name.trim();
    const eventType = input.eventType.trim();
    const actionPrompt = input.actionPrompt.trim();
    const operator: TriggerRuleOperator = input.operator ?? 'contains';
    const targetValue = input.targetValue ?? input.contains;
    const fromValue = input.fromValue;
    if (!name || !eventType || !actionPrompt) {
      throw new Error('Trigger name, eventType, and actionPrompt cannot be empty');
    }
    if (operator === 'gt' || operator === 'gte' || operator === 'lt' || operator === 'lte') {
      if (targetValue === undefined || numericOf(targetValue) === null) {
        throw new Error(`Trigger operator "${operator}" requires a finite numeric targetValue`);
      }
    }
    const extractor = input.extractor;
    if (extractor) validateExtractorSpec(extractor);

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
      extractor ? JSON.stringify(extractor) : null,
      actionPrompt,
      grantId ?? null,
      grantDigest ?? null,
      grantApprovedAction ? JSON.stringify(grantApprovedAction) : null,
      cooldownMs,
      maxPerHour ?? null,
    );
    this.onListChanged?.();

    return {
      id,
      name,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      eventType,
      operator,
      ...(targetValue !== undefined ? { contains: targetValue, targetValue } : {}),
      ...(fromValue !== undefined ? { fromValue } : {}),
      ...(extractor ? { extractor } : {}),
      actionPrompt,
      ...(grantId !== undefined ? { grantId, grantDigest, grantApprovedAction } : {}),
      cooldownMs,
      ...(maxPerHour !== undefined ? { maxPerHour } : {}),
      enabled: true,
    };
  }

  private verifiedGrant(grantId: string, grantDigest?: string): TriggerActionGrant {
    const grant = this.getGrant(grantId);
    const verified = verifyActionGrant(grant, grantDigest ?? grant?.digest ?? '');
    if (!verified.ok) throw new Error(verified.reason);
    return verified.grant;
  }

  /** Has a trigger run the command of a grant as it is now, or with `null` send its prompt again. */
  setGrant(id: string, grantId: string | null): TriggerRule | undefined {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    const grant = grantId === null ? undefined : this.verifiedGrant(grantId);
    this.db.query('UPDATE mod_triggers SET grant_id = ?, grant_digest = ?, grant_approved_action_json = ? WHERE id = ?')
      .run(grant?.id ?? null, grant?.digest ?? null, grant ? JSON.stringify(grant.approvedAction) : null, id);
    this.onListChanged?.();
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
    return this.listRaw();
  }

  /** The triggers with what runs and waits for each. */
  listWithRuns(): Array<TriggerRule & Pick<ListedTrigger, 'running' | 'waiting'>> {
    if (this.disposed) return [];
    const waiting = new Map(this.db.query<{ trigger_id: string; cnt: number }, []>(
      "SELECT trigger_id, COUNT(*) AS cnt FROM mod_trigger_firings WHERE status = 'waiting' GROUP BY trigger_id",
    ).all().map((row) => [row.trigger_id, row.cnt]));
    const running = [...this.running];
    return this.listRaw().map((rule) => ({
      ...rule,
      running: running.flatMap(([id, { triggerId, startedAt }]) => (triggerId === rule.id ? [{ id, startedAt }] : [])),
      waiting: waiting.get(rule.id) ?? 0,
    }));
  }

  delete(id: string): boolean {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    this.db.query('DELETE FROM mod_trigger_rate_overflow WHERE trigger_id = ?').run(id);
    const isDeleted = this.db.query('DELETE FROM mod_triggers WHERE id = ?').run(id).changes > 0;
    this.takeOutWaiting(id, TRIGGER_GONE);
    for (const { triggerId, stop } of this.running.values()) if (triggerId === id) stop(TRIGGER_GONE_MEANWHILE);
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
  }

  listFirings(triggerId?: string, limit = 50, offset = 0): TriggerFiringRecord[] {
    if (this.disposed) return [];
    const cap = Math.max(1, Math.min(limit, 500));
    const rows = triggerId
      ? this.db.query<FiringDbRow, [string, number, number]>(
          'SELECT * FROM mod_trigger_firings WHERE trigger_id = ? ORDER BY fired_at DESC, rowid DESC LIMIT ? OFFSET ?',
        ).all(triggerId, cap, offset)
      : this.db.query<FiringDbRow, [number, number]>(
          'SELECT * FROM mod_trigger_firings ORDER BY fired_at DESC, rowid DESC LIMIT ? OFFSET ?',
        ).all(cap, offset);
    return rows.map((r) => {
      const { about } = safeParseJson<TriggerSource>(r.source_json) ?? {};
      return {
        id: r.id,
        triggerId: r.trigger_id,
        eventType: r.event_type,
        observationHash: r.observation_hash,
        observationSample: r.observation_sample,
        ...(about !== undefined ? { about } : {}),
        ...(r.grant_id !== null ? { grantId: r.grant_id } : {}),
        status: r.status as TriggerFiringRecord['status'],
        ...(r.detail !== null ? { detail: r.detail } : {}),
        firedAt: r.fired_at,
      };
    });
  }

  countFirings(triggerId?: string): number {
    if (this.disposed) return 0;
    const row = triggerId
      ? this.db.query<{ cnt: number }, [string]>('SELECT COUNT(*) AS cnt FROM mod_trigger_firings WHERE trigger_id = ?').get(triggerId)
      : this.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM mod_trigger_firings').get();
    return row?.cnt ?? 0;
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

  private recordFiring(
    triggerId: string,
    eventType: string,
    obs: TriggerObservation,
    status: TriggerFiringRecord['status'],
    now: number,
    grantId?: string,
    source?: TriggerSource,
  ): string {
    const id = `fire_${randomUUID().slice(0, 10)}`;
    const stored = storedObservation(obs);
    this.db.query(`
      INSERT INTO mod_trigger_firings
      (id, trigger_id, event_type, observation_hash, observation_sample, grant_id, status, fired_at, source_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, triggerId, eventType, stored.hash, stored.text, grantId ?? null, status, now, source ? JSON.stringify(source) : null);
    this.pruneFirings(now);
    return id;
  }

  /** Keeps the latest 2000 firings, those of the last hour for rules that count them, and all that wait or run. */
  private pruneFirings(now: number): void {
    const { over } = this.db.query<{ over: number }, []>(`
      SELECT (SELECT COUNT(*) FROM mod_trigger_firings) - (SELECT COUNT(*) FROM mod_trigger_firings WHERE status = 'waiting') > 2000 AS over
    `).get() ?? { over: 1 };
    if (!over) return;
    const cutoff = now - 3_600_000;
    this.db.query(`
      DELETE FROM mod_trigger_firings
      WHERE id NOT IN (SELECT id FROM mod_trigger_firings WHERE status <> 'waiting' ORDER BY fired_at DESC, rowid DESC LIMIT 2000)
        AND status NOT IN ('waiting', 'pending')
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
    const totalRow = this.db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM mod_trigger_firings WHERE status <> 'waiting'").get();
    if ((totalRow?.cnt ?? 0) > 25_000) {
      this.db.query(`
        DELETE FROM mod_trigger_firings
        WHERE status NOT IN ('waiting', 'pending')
          AND (fired_at < ? OR trigger_id NOT IN (SELECT id FROM mod_triggers WHERE max_per_hour IS NOT NULL))
      `).run(cutoff);

      const remainingRow = this.db.query<{ cnt: number }, []>("SELECT COUNT(*) AS cnt FROM mod_trigger_firings WHERE status <> 'waiting'").get();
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
            WHERE status NOT IN ('waiting', 'pending')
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
  }

  private updateFiringStatus(
    firingId: string,
    status: TriggerFiringRecord['status'],
    detail?: string,
  ): void {
    if (this.disposed) return;
    try {
      this.db.query('UPDATE mod_trigger_firings SET status = ?, detail = ? WHERE id = ?').run(
        status,
        detail ?? null,
        firingId,
      );
      this.onListChanged?.();
    } catch (err) {
      if (this.disposed || (err instanceof Error && /closed/i.test(err.message))) return;
      throw err;
    }
  }

  /**
   * The rules that are for an event of this type. Without `executeGrants` those with a grant are left alone, so that
   * neither their cooldown nor their `maxPerHour` is used up and no firing is noted for something that isn't run.
   */
  private rulesFor(eventType: string, executeGrants: boolean): TriggerRule[] {
    return this.listRaw().filter((rule) => rule.enabled
      && (executeGrants || !rule.grantId)
      && (rule.eventType === '*' || rule.eventType === eventType.trim() || rule.eventType === eventType));
  }

  /** What each rule finds in an event, by the id of the rule. */
  private *readEvent(rules: readonly TriggerRule[], payloadText: string, now: number): Generator<void, ReadonlyMap<string, TriggerObservation>> {
    const event = new EventPayload(payloadText);
    const found = new Map<string, TriggerObservation>();
    for (const { id, extractor } of rules) {
      try {
        found.set(id, !extractor || extractor.kind === 'raw' ? event.observation(now) : toObservation(yield* extracting(event, extractor), now));
      } catch {
        // There is nothing in it that this rule could look at
      }
      yield;
    }
    return found;
  }

  /** Compares what the rules have found with what they wait for. */
  private compareEvent(
    eventType: string,
    found: ReadonlyMap<string, TriggerObservation>,
    now: number,
    executeGrants: boolean,
    /** Given when what fires is set off then. */
    source?: TriggerSource,
  ): TriggerEvaluationOutcome[] {
    const trimmedEventType = eventType.trim();
    const runAtomic = this.db.transaction(() => {
      const matches: TriggerEvaluationOutcome[] = [];
      for (const rule of this.rulesFor(eventType, executeGrants)) {
        const observation = found.get(rule.id);
        if (!observation) continue;
        const stored = storedObservation(observation);

        const matched = matchesCondition({
          operator: rule.operator,
          current: observation,
          previous: rule.lastObservation,
          targetValue: rule.targetValue ?? rule.contains,
          fromValue: rule.fromValue,
        });

        // Always persist the latest observation so `changed` and `transition` have accurate prior state
        this.db.query('UPDATE mod_triggers SET last_observation_json = ? WHERE id = ?').run(
          JSON.stringify(stored),
          rule.id,
        );

        if (!matched) continue;
        if (rule.lastFiredAt !== undefined && now - rule.lastFiredAt < rule.cooldownMs) continue;
        if (rule.maxPerHour !== undefined && this.countFiringsInLastHour(rule.id, now) >= rule.maxPerHour) continue;

        this.db.query('UPDATE mod_triggers SET last_fired_at = ? WHERE id = ?').run(now, rule.id);
        const isSetOff = source !== undefined && (rule.grantId !== undefined || this.onPromptTrigger !== undefined);
        const firingId = this.recordFiring(
          rule.id,
          trimmedEventType,
          stored,
          isSetOff ? 'waiting' : 'fired',
          now,
          rule.grantId,
          isSetOff ? source : undefined,
        );
        matches.push({
          rule: { ...rule, lastFiredAt: now, lastObservation: stored },
          observation: stored,
          firingId,
        });
      }
      return matches;
    });
    const matches = runAtomic.immediate();
    if (matches.length > 0) this.onListChanged?.();
    return matches;
  }

  /** Reads and compares one event after the other, as they came. A long one is read in steps. */
  private evaluateInTurn(
    eventType: string,
    payloadText: string,
    now: number,
    executeGrants: boolean,
    source: TriggerSource,
  ): Promise<TriggerEvaluationOutcome[]> {
    const turn = this.lastEvent.then(async () => {
      if (this.disposed) return [];
      const rules = this.rulesFor(eventType, executeGrants);
      if (rules.length === 0) return [];
      const found = await doInSteps(this.readEvent(rules, payloadText, now));
      return this.disposed ? [] : this.compareEvent(eventType, found, now, executeGrants, source);
    });
    this.lastEvent = turn.catch(() => {}).then(() => {
      if (this.pace.isDue()) return this.pace.rest();
    });
    return turn;
  }

  /** What an event would set off, without anything else going on meanwhile. Nothing is run. */
  evaluateDetailed(
    eventType: string,
    payloadText: string,
    now = Date.now(),
    originSessionId?: string,
  ): TriggerEvaluationOutcome[] {
    if (this.disposed || (originSessionId && this.isTriggerOriginSession(originSessionId, now))) return [];
    const rules = this.rulesFor(eventType, false);
    if (rules.length === 0) return [];
    return this.compareEvent(eventType, doAtOnce(this.readEvent(rules, payloadText, now)), now, false);
  }

  evaluate(
    eventType: string,
    payloadText: string,
    now = Date.now(),
    originSessionId?: string,
  ): TriggerRule[] {
    return this.evaluateDetailed(eventType, payloadText, now, originSessionId).map((m) => m.rule);
  }

  /** Sets off what an event is for. The answer comes when the commands among it have ended. */
  async evaluateAndExecute(
    eventType: string,
    payloadText: string,
    now = Date.now(),
    { originSessionId, executeGrants = true, source = {} }: Omit<StreamOptions, 'now'> & { readonly source?: TriggerSource | undefined } = {},
  ): Promise<TriggerEvaluationOutcome[]> {
    if (this.disposed || (originSessionId && this.isTriggerOriginSession(originSessionId, now))) return [];
    return this.setOffAll(await this.evaluateInTurn(eventType, payloadText, now, executeGrants, source), source);
  }

  private async setOffAll(matched: readonly TriggerEvaluationOutcome[], source: TriggerSource): Promise<TriggerEvaluationOutcome[]> {
    if (this.disposed) return [];
    const outcomes = await Promise.all(matched.map(async (outcome) => {
      const grantResult = await this.setOff(outcome, source);
      return grantResult ? { ...outcome, grantResult } : outcome;
    }));
    return this.disposed ? [] : outcomes;
  }

  // ---- Stream Line Watchers ----

  createStreamWatcher(config: Omit<StreamWatcherConfig, 'id'> & { readonly id?: string | undefined }): {
    readonly id: string;
    readonly eventType: string;
  } {
    if (this.disposed) throw new Error(SWITCHED_OFF);
    const id = config.id?.trim() || `stream_${randomUUID().slice(0, 10)}`;
    const proc = new StreamLineProcessor({ ...config, id });
    this.streamWatchers.set(id, proc);
    return { id, eventType: proc.eventType };
  }

  /** Takes the next piece of a stream, and compares the lines that end in it. */
  pushStreamChunk(id: string, chunk: string, { now = Date.now(), ...options }: StreamOptions = {}): Promise<StreamAnswer> {
    return this.readStream(id, (proc) => doInSteps(proc.pushSteps(chunk, now)), { now, ...options });
  }

  /** Compares what a stream has left, with `finish` also a line that has no end. */
  flushStreamWatcher(id: string, finish = false, { now = Date.now(), ...options }: StreamOptions = {}): Promise<StreamAnswer> {
    return this.readStream(id, (proc) => (finish ? doInSteps(proc.finishSteps(now)) : proc.flush()), { now, ...options });
  }

  private async readStream(
    id: string,
    read: (proc: StreamLineProcessor) => Promise<StreamLineEvent[]> | StreamLineEvent[],
    { now, originSessionId, executeGrants = false }: StreamOptions & { readonly now: number },
  ): Promise<StreamAnswer> {
    if (this.disposed) return { events: [], fired: [], outcomes: [], stats: EMPTY_STREAM_STATS };
    const proc = this.streamWatchers.get(id);
    if (!proc) throw new Error(`Stream watcher not found: ${id}`);
    if (originSessionId && this.isTriggerOriginSession(originSessionId, now)) {
      return { events: [], fired: [], outcomes: [], stats: proc.stats() };
    }
    const turn = proc.lastPiece.then(async () => {
      const events = await read(proc);
      const matched: TriggerEvaluationOutcome[] = [];
      for (const { eventType, line, at } of events) matched.push(...await this.evaluateInTurn(eventType, line, at, executeGrants, {}));
      return { events: events.map(shownLine), matched, stats: proc.stats() };
    });
    proc.lastPiece = turn.catch(() => {});
    const { events, matched, stats } = await turn;
    const outcomes = await this.setOffAll(matched, {});
    return { events, fired: outcomes.map((o) => o.rule), outcomes, stats };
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
    for (const { leave } of this.waiting.values()) leave();
    this.waiting.clear();
    for (const controller of this.activeGrantControllers) {
      try {
        controller.abort(new Error(SWITCHED_OFF));
      } catch {
        // ignore abort errors
      }
    }
    this.activeGrantControllers.clear();
    try {
      this.db.query(`
        UPDATE mod_trigger_firings
        SET status = 'stopped', detail = COALESCE(detail, ?)
        WHERE status = 'pending'
      `).run(this.isEnding?.() ? GOODVIBES_ENDED : TRIGGERS_OFF_MEANWHILE);
      if (!this.isEnding?.()) this.leaveOutStored(TRIGGERS_OFF);
    } catch (err) {
      if (!(err instanceof Error && /closed/i.test(err.message))) {
        // best-effort finalization on dispose
      }
    }
    this.clearStreamWatchers();
  }
}

const extractorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('raw') }),
  z.object({ kind: z.literal('jsonpath'), path: z.string().min(1) }),
  z.object({ kind: z.literal('regex'), pattern: z.string().min(1), group: z.number().int().min(0).optional() }),
  z.object({ kind: z.literal('jq'), expr: z.string().min(1) }),
]);

export function createTriggersModule(
  db: Database,
  onEngineReady?: (engine: TriggerEngine | null) => void,
  options?: TriggerEngineOptions & {
    readonly onBusEvent?: ((env: EventEnvelope) => void) | undefined;
    readonly busCursorDb?: Database | undefined;
    readonly resolveProject?: ProjectResolver | undefined;
    /** Resolves when the start of GoodVibes is over and what waited can go on. */
    readonly whenStarted?: (() => Promise<void>) | undefined;
    readonly forAgent?: TriggersForAgent | undefined;
  },
): GoodVibesModule {
  let engine: TriggerEngine | null = null;
  let unsubBus: (() => void) | null = null;
  let disposed = false;
  let generation = 0;
  return defineModule({
    manifest: {
      id: 'mod-triggers',
      name: 'Event Triggers',
      version: '4.7.0',
      kind: 'tool-pack',
      description: 'Event-driven trigger rules with jsonpath/regex/jq extractors, stream watchers, and owner-confirmed action grants',
      capabilities: [
        'triggers.create',
        'triggers.list',
        'triggers.evaluate',
        'triggers.setGrant',
        'triggers.delete',
        'triggers.stop',
        'triggers.takeOutWaiting',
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
      activeEngine.onListChanged = () => ctx.listChanged?.('triggers');
      const assertActive = (): TriggerEngine => {
        if (disposed || gen !== generation || !engine) {
          throw new Error(SWITCHED_OFF);
        }
        return activeEngine;
      };
      onEngineReady?.(activeEngine);
      void Promise.resolve(options?.whenStarted?.()).then(() => activeEngine.goOnWaiting()).catch(() => {});
      ctx.registerTool?.(triggersTool(assertActive, options?.forAgent));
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
        description: 'List trigger rules, with their commands that run now and how many wait for a free place',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ triggers: assertActive().listWithRuns() }),
      });
      ctx.registerRpc({
        method: 'triggers.stop',
        riskClass: 'admin',
        description: 'Stop a command that runs for a trigger, by the id of its firing',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async ({ id }) => ({ stopped: assertActive().stopRunning(id) }),
      });
      ctx.registerRpc({
        method: 'triggers.takeOutWaiting',
        riskClass: 'admin',
        description: 'Take out what waits for a free place for a trigger, so that it does not run',
        inputSchema: z.object({ triggerId: z.string().min(1) }),
        handler: async ({ triggerId }) => ({ takenOut: assertActive().takeOutWaiting(triggerId) }),
      });
      ctx.registerRpc({
        method: 'triggers.evaluate',
        riskClass: 'exec',
        description: 'Evaluate an event against active trigger rules and optionally execute pinned action grants',
        inputSchema: z.object({
          eventType: z.string().min(1),
          payloadText: z.string(),
          executeGrants: z.boolean().optional(),
          originSessionId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => {
          const { eventType, payloadText, originSessionId, executeGrants = false } = p;
          const outcomes = await assertActive().evaluateAndExecute(eventType, payloadText, undefined, { originSessionId, executeGrants });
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
        description: 'List what a trigger, or all of them, did, newest first, and how much there is',
        inputSchema: z.object({
          triggerId: z.string().min(1).optional(),
          limit: z.number().int().min(1).max(500).optional(),
          offset: z.number().int().min(0).optional(),
        }).optional(),
        handler: async (p) => ({
          firings: assertActive().listFirings(p?.triggerId, p?.limit, p?.offset),
          total: assertActive().countFirings(p?.triggerId),
        }),
      });
      ctx.registerRpc({
        method: 'triggers.grants.register',
        riskClass: 'admin',
        description: 'Register an immutable owner-confirmed action grant',
        inputSchema: z.object({
          id: z.string().trim().min(1),
          description: z.string().trim().min(1),
          command: z.string().trim().min(1),
          args: z.array(z.string()).optional(),
          cwd: z.string().trim().min(1).optional(),
          confirmedBy: z.string().trim().min(1),
          /** The person knows that there is one of this name. The triggers that have it run nothing until they are given the new one. */
          replaces: z.boolean().optional(),
        }),
        handler: async ({ replaces, ...command }) => {
          const engine = assertActive();
          if (!replaces && engine.getGrant(command.id)) {
            throw new Error(`There is a command "${command.id}" already. Choose another short name, or take that one back first.`);
          }
          return engine.registerGrant(command);
        },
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
          matchPattern: z.string().optional(),
          excludePattern: z.string().optional(),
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
          chunk: z.string(),
          executeGrants: z.boolean().optional(),
          originSessionId: z.string().trim().min(1).optional(),
        }),
        handler: async ({ id, chunk, ...options }) => assertActive().pushStreamChunk(id, chunk, options),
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
        handler: async ({ id, finish, ...options }) => assertActive().flushStreamWatcher(id, finish, options),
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
