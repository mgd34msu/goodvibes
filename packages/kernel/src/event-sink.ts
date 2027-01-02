import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  canBeStoredLater,
  chmodPrivateFile,
  ensurePrivateDir,
  fillMessageIndex,
  giveMessageIndexUp,
  keepMessageIndex,
  realPath,
  UNINDEXED_ROWS,
  withReason,
} from '@goodvibes/sandbox';
import { approvalExtraJson, readApprovalExtra } from './approval-extra-fields.ts';
import { ChangeNotice, LIST_TOLD_EVERY_MS } from './change-notice.ts';
import { ChatChanges, deleteUnlessAdded, isAside } from './bulk-message-writes.ts';
import { findChats, foundTexts, type ChatSearch, type FoundTexts } from './chat-search.ts';
import { CLAUDE_COST_MIGRATIONS, CLAUDE_COST_MIGRATIONS_NAMESPACE } from './claude-cost-migration.ts';
import { CopiedChat } from './chat-replica.ts';
import { detectFilesystemTypeForPath, isWalUnsafeFilesystem } from './home-lock.ts';
import { keepStatements } from './prepared-statement-cache.ts';
import { lockAtBegin } from './immediate-transactions.ts';
import {
  CORE_MIGRATIONS,
  runSchemaMigrations,
  type RunSchemaMigrationsOptions,
  type SchemaMigrationResult,
  type SchemaMigrationSpec,
} from './migrations.ts';
import {
  DEFAULT_EVENT_RETENTION_POLICY,
  normalizeEventRetentionPolicy,
  persistLastEventSeqInTx,
  readArchivedThroughSeqFromDb,
  readCurrentSeqFromDb,
  runEventRetentionPass,
  type EventRetentionPassResult,
  type EventRetentionPolicy,
} from './event-retention.ts';
import {
  buildFts5MatchQuery,
  isFts5StructuralCorruptionError,
  quickCheck,
  sessionsWithTitle,
  SqliteReadWorkerClient,
  SqliteReadWorkerClosedError,
  type SearchSessionsAndMessagesResult,
} from './sqlite-read-worker.ts';
import { readEventsSince, type ReadEventsSinceResult } from './events-since.ts';
import { LongEvents } from './large-event-cache.ts';
import {
  StreamingDeltaCoalescer,
  type PendingStreamingDelta,
} from './delta-coalescer.ts';
import { ownLevelsOf, SELECT_SESSIONS, withOwnLevels } from './session-level-overrides.ts';
import { countsForAll, readGivenSettings, settingsOfRun, type GivenSettings, type RunSettings } from './settings-of-run.ts';
import { rowToProject, SELECT_ALL_PROJECTS, type ProjectRow } from './project-rows.ts';
import * as treeDurable from './session-tree-and-durable.ts';
import { leadsToLeaf, newestMessageId, TranscriptProjection } from './transcript-projection.ts';
import { listFailureNotes, listNotes, readAgentRun, readAgentRuns, withTranscript } from './transcript.ts';
import { PluginValues } from './plugin-values.ts';
import { StepwiseWrites } from './incremental-writes.ts';
import { bringsVeryLongText, eventToStore } from './event-storage.ts';
import { readHere, type TableQuery } from './background-table-reads.ts';
import { ToolMemory } from './tool-memory.ts';
import { hasTextsToMend, mendTexts, tornTexts } from './split-surrogate-repair.ts';
import { keepTextsWhole } from './surrogate-pair-guard.ts';
import { wordsOf, type NextWord } from './word-index.ts';
import {
  ASSISTANT_CHAT_ID,
  ASSISTANT_ELSEWHERE,
  AUTONOMY_LEVELS,
  CUT_OFF_REPLIES,
  failedReply,
  foldedSearchTerms,
  foldSearchText,
  holdsEveryTerm,
  isEndCutOff,
  isStillEmpty,
  permissionModeToAutonomyLevel,
  ReasoningEffortSchema,
  RPC_RESEND_WITHIN_MS,
  upToFailure,
  upToMessage,
  withoutOpenCalls,
  withProgress,
  withToolAttachments,
  WORKFLOW_NODE_PREFIX,
  writtenOf,
  type AcpAgentRecord,
  type AgentRunRecord,
  type ApprovalRecord,
  type AttachmentRecord,
  type AutonomyLevel,
  type BranchSummaryRecord,
  type CheckpointRecord,
  type CodemodeJournalEntry,
  type CodemodeRunRecord,
  type CodemodeRunStatus,
  type CopiedHome,
  type DriverId,
  type DriverStatusRecord,
  type EventEnvelope,
  type FailedModule,
  type FleetNodeRecord,
  type FoundChats,
  type MessagePart,
  type MessageRecord,
  type OneUseSecretPromptRecord,
  type PermissionMode,
  type PreviewTargetRecord,
  type ProjectRecord,
  type QueuedMessageRecord,
  type ReasoningEffort,
  type SessionDetailSnapshot,
  type SessionEvent,
  type SessionNote,
  type SessionRecord,
  type SessionWorkspaceRoot,
  type ShellSnapshot,
  type ToolActivitySummary,
  type TurnSignalRecord,
  type TurnSuspensionRecord,
  type TurnUsage,
  addTextPart,
  addThinkingPart,
  agentRows,
  firstChars,
  modelFailureNoteId,
} from '@goodvibes/contracts';

export { buildFts5MatchQuery };
export type { PendingStreamingDelta, ReadEventsSinceResult, SearchSessionsAndMessagesResult };

export type OutboxReplayClass = 'replay_safe' | 'process_bound';

/** The replies to a person, the replies that began by themselves, and everything that is no reply, each in a line of its own. */
export type OutboxLine = 'person' | 'work' | 'effect';

const OUTBOX_LINE_SQL = `CASE WHEN kind <> 'run_turn' THEN 'effect' WHEN json_extract(payload_json, '$.beganByItself') THEN 'work' ELSE 'person' END`;

interface OutboxFilter {
  readonly excludeKinds?: readonly string[] | undefined;
  readonly lines?: readonly OutboxLine[] | undefined;
  /** The sessions in which no turn begins now. */
  readonly heldSessions?: readonly string[] | undefined;
}

function outboxFilterSql({ excludeKinds = [], lines, heldSessions = [] }: OutboxFilter = {}): { readonly sql: string; readonly params: readonly string[] } {
  const kinds = excludeKinds.filter((kind) => kind.length > 0);
  const marks = (values: readonly string[]): string => values.map(() => '?').join(', ');
  return {
    sql: [
      ...(kinds.length > 0 ? [` AND kind NOT IN (${marks(kinds)})`] : []),
      ...(lines ? [` AND ${OUTBOX_LINE_SQL} IN (${marks(lines)})`] : []),
      ...(heldSessions.length > 0 ? [` AND (kind <> 'run_turn' OR session_id IS NULL OR session_id NOT IN (${marks(heldSessions)}))`] : []),
    ].join(''),
    params: [...kinds, ...(lines ?? []), ...heldSessions],
  };
}

export interface CommitEntry {
  readonly event: SessionEvent;
  readonly sessionId?: string | undefined;
  /** The text a tool gave back, saved with its `turn.tool_result` and left out of the event. */
  readonly toolOutput?: string | undefined;
  /** When it happened, if that was before now. */
  readonly at?: number | undefined;
}

/** What the assistant and its agents ask the user on other machines. */
export type AskedElsewhere = Omit<Extract<SessionEvent, { type: 'approvals.elsewhere' }>, 'type'>;

type StartedTurn = Omit<Extract<SessionEvent, { type: 'turn.started' }>, 'type' | 'branchId' | 'goesOnFrom'>;

export interface OutboxEffectInput {
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly sessionId?: string | undefined;
  readonly replayClass?: OutboxReplayClass | undefined;
  readonly maxAttempts?: number | undefined;
}

export interface OutboxRow {
  readonly id: number;
  readonly eventSeq: number;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly sessionId?: string | undefined;
  readonly replayClass: OutboxReplayClass;
  readonly ownerEpoch?: number | undefined;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number;
  readonly lastError?: string | undefined;
  readonly deadLetteredAt?: number | undefined;
}

export interface OutboxPage {
  readonly rows: readonly OutboxRow[];
  /** What asks for the page after this one. The last page has none. */
  readonly nextCursor?: string | undefined;
  /** How many there are on all pages. */
  readonly total: number;
}

/** A turn that goes on with work that was cut off. */
export interface TurnContinuation {
  /** It goes on with a reply, not only with work left in the background. */
  readonly continuesReply: boolean;
  /** How often in a row this work was cut off without GoodVibes having been stopped. */
  readonly crashes: number;
}

/** A turn that was running when GoodVibes ended. */
export interface CutOffTurn {
  readonly sessionId: string;
  readonly turnId: string;
  readonly assistantMessageId: string;
  readonly explicitOwnerTurn: boolean;
  /** No person had asked for it: a schedule, a step of a workflow or an agent had. */
  readonly beganByItself: boolean;
  /** GoodVibes was stopped, by an update for example, and did not crash. */
  readonly isStopped: boolean;
  /** What it waited for an answer to. */
  readonly asked?: string | undefined;
  readonly continuation?: TurnContinuation | undefined;
  /** The settings that the run had which it is for. */
  readonly settings?: GivenSettings | undefined;
  /** What the machine is called that it ran on, when that was another one, which can't be reached any more. */
  readonly on?: string | undefined;
  /** That is this machine, which couldn't be reached for a while: another one had ended what the reply asked. */
  readonly isBack?: boolean | undefined;
}

/** What these cards have asked, in the words that the user has read. */
export function askedWith(cards: readonly ApprovalRecord[]): string | undefined {
  const asked = cards.flatMap(({ questions, summary }) => questions?.map(({ question }) => question) ?? [summary]);
  return asked.length > 0 ? asked.map((text) => `"${text}"`).join(', ') : undefined;
}

export function readTurnContinuation(value: unknown): TurnContinuation | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { continuesReply, crashes } = value as Record<string, unknown>;
  return typeof crashes === 'number' ? { continuesReply: continuesReply === true, crashes } : undefined;
}

/** What a call or a file changes in a message. */
interface MessageWithCalls {
  readonly id: string;
  readonly tools_json: string | null;
  readonly attachments_json: string | null;
}

/** Why nobody can answer a card any more. */
const STARTED_AGAIN = 'GoodVibes started again before you answered';

/** What `turnAtWork` gives, after it was stored or has come from another machine. */
export function readRunTurn(value: unknown): Omit<CutOffTurn, 'asked' | 'on'> | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { sessionId, turnId, assistantMessageId, explicitOwnerTurn, beganByItself, isStopped, continuation, settings } = value as Record<string, unknown>;
  if (typeof sessionId !== 'string' || typeof turnId !== 'string' || typeof assistantMessageId !== 'string') return undefined;
  const given = readGivenSettings(settings);
  return {
    sessionId,
    turnId,
    assistantMessageId,
    explicitOwnerTurn: explicitOwnerTurn === true,
    beganByItself: beganByItself === true,
    isStopped: isStopped === true,
    continuation: readTurnContinuation(continuation),
    ...(given ? { settings: given } : {}),
  };
}

function parseRunTurn(json: string): Omit<CutOffTurn, 'asked' | 'on'> | undefined {
  try {
    return readRunTurn(JSON.parse(json));
  } catch {
    return undefined;
  }
}

export interface EventSinkOptions {
  /** Override detected filesystem type (primarily for deterministic testing). */
  readonly filesystemType?: string | null | undefined;
  /** Override platform check (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform | undefined;
  /** Override `/proc/self/mountinfo` content (primarily for deterministic testing). */
  readonly mountInfoContent?: string | undefined;
  /** Optional base data directory for event archives (defaults to `dirname(dbPath)` for file-backed DBs). */
  readonly dataDir?: string | undefined;
  /** Optional initial event-log retention policy. */
  readonly retentionPolicy?: Partial<EventRetentionPolicy> | undefined;
  /** Optional provider returning active secret values to redact from archived event logs. */
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  /** What clients are told the service is called. */
  readonly serviceId?: string | undefined;
  /** And the computer it runs on. A person can give it another name at any time. */
  readonly computerName?: (() => string) | undefined;
}

export interface EventSinkDiagnostics {
  readonly journalMode: string;
  readonly synchronousMode: 'FULL' | 'NORMAL';
  readonly filesystemType: string | null;
  readonly runtimeEpoch: number;
  readonly checkpointFullfsync: boolean;
  readonly fts5Enabled: boolean;
  readonly integrityWarning: string | null;
  /** The run before did not close the file, and it has not been read through for damage yet. */
  readonly isToBeChecked: boolean;
}

/** Under this key a database says in which run it was closed at the end. The next run then needs no look at the whole file. */
const CLOSED_IN_RUN = 'closed_in_run';

/** A reply that is over ended when it did, whatever its calls bring after that. */
const CHANGED_WHILE_RUNNING_SQL = "updated_at = CASE WHEN delivery_state = 'streaming' THEN ? ELSE updated_at END";

/** How a mark of a message is stored. One that isn't given stays as it was when the message is there already. */
const flag = (isSet: boolean | undefined): number | null => (isSet === undefined ? null : isSet ? 1 : 0);

/** Whether the last one that wrote to a `goodvibes.db` also closed it. */
function wasClosedAtTheEnd(db: Database): boolean {
  return db.query(`
    SELECT 1 FROM runtime_meta AS closed JOIN runtime_meta AS run ON run.key = 'runtime_epoch' AND run.value_int = closed.value_int
    WHERE closed.key = ?
  `).get(CLOSED_IN_RUN) !== null;
}

export type QueuedMessageWithAttachments = QueuedMessageRecord & {
  readonly attachments?: readonly AttachmentRecord[] | undefined;
};

export type EventSubscriber = (envelope: EventEnvelope) => void;
export type IfUndone = (takeBack: () => void) => void;
type KeepWithEvent = (event: SessionEvent, ifUndone: IfUndone) => void;

export class EventSink implements treeDurable.CodemodeJournalStore {
  readonly db: Database;
  readonly journalMode: string;
  readonly synchronousMode: 'FULL' | 'NORMAL';
  readonly filesystemType: string | null;
  private readonly dataDir: string | undefined;
  private readonly checkpointFullfsync: boolean;
  private integrityWarning: string | null = null;
  private isToBeChecked = false;
  private runtimeEpoch = 0;
  private fts5Enabled = false;
  private retentionPolicy: EventRetentionPolicy;
  private secretValuesProvider: (() => readonly string[]) | undefined;
  private readonly readWorker: SqliteReadWorkerClient | null;
  /** Another thread for what may take long, searches and waiting for the disk, so that it holds up nobody who opens a conversation. */
  private readonly longWorker: SqliteReadWorkerClient | null;
  private lastLongJob: Promise<unknown> = Promise.resolve();
  /** And one for what the modules read from their large tables. */
  private readonly moduleWorker: SqliteReadWorkerClient | null;
  /** And one that reads the whole file, which takes a minute for a few GB. */
  private readonly checkWorker: SqliteReadWorkerClient | null;
  /** The runs at work that have settings of their own, the newest last. */
  readonly runsWithSettings = new Set<RunSettings>();
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly keepers: KeepWithEvent[] = [];
  /** What the keepers have changed in memory since the running transaction began. */
  private readonly takeBacks: (() => void)[] = [];
  private readonly fanoutQueue: EventEnvelope[] = [];
  private readonly longEvents = new LongEvents();
  private fanningOut = false;
  private readonly onceTold: (() => void)[] = [];
  private readonly liveDeltaSubscribers = new Set<EventSubscriber>();
  private previewTargets: PreviewTargetRecord[] = [];
  private driverStatuses: DriverStatusRecord[] = [];
  private failedModules: FailedModule[] = [];
  private modulesOff: string[] | undefined;
  private copiedHome: CopiedHome | undefined;
  private endsAfter: string | undefined;
  readonly serviceId: string | undefined;
  readonly computerName: () => string | undefined;
  /** The secrets agents wait for. The wait doesn't outlive the service, so nothing of it is stored. */
  private readonly openSecretPrompts = new Map<string, OneUseSecretPromptRecord>();
  /** What is asked on the user's other machines and can be answered here. Each of them keeps its own. */
  private askedElsewhere: AskedElsewhere = { approvals: [], secretPrompts: [] };
  private eventsSincePrune = 0;
  /** Ends when the archive that is being written is on the disk and its events are deleted. */
  private archiving: Promise<void> | undefined;
  /** Is called when something joins or leaves what a restart cut off or what failed at every try. */
  onUndelivered?: (() => void) | undefined;
  private readonly undelivered = new ChangeNotice(() => this.onUndelivered?.(), LIST_TOLD_EVERY_MS);
  private readonly deltaCoalescer = new StreamingDeltaCoalescer();
  readonly transcript: TranscriptProjection;
  private readonly stepwise: StepwiseWrites;
  /** Takes many messages into a chat or out of it. */
  readonly chatChanges: ChatChanges;
  readonly pluginValues: PluginValues;
  readonly toolMemory: ToolMemory;
  /** The chat of the assistant, which all of the user's machines have. */
  readonly copiedChat: CopiedChat;
  private closed = false;

  constructor(dbPath: string, options?: EventSinkOptions) {
    const effectivePlatform = options?.platform ?? process.platform;
    let dbAlreadyExists = false;
    let walSidecarExists = false;
    this.dataDir = options?.dataDir ?? (dbPath !== ':memory:' ? dirname(dbPath) : undefined);
    this.secretValuesProvider = options?.secretValuesProvider;
    this.serviceId = options?.serviceId;
    this.computerName = options?.computerName ?? (() => undefined);
    this.retentionPolicy = options?.retentionPolicy
      ? normalizeEventRetentionPolicy(options.retentionPolicy, this.dataDir)
      : DEFAULT_EVENT_RETENTION_POLICY;
    if (dbPath !== ':memory:') {
      ensurePrivateDir(dirname(dbPath));
      try {
        dbAlreadyExists = existsSync(dbPath) && statSync(dbPath).size > 0;
      } catch {
        dbAlreadyExists = false;
      }
      walSidecarExists = existsSync(`${dbPath}-wal`);
      this.filesystemType = options?.filesystemType !== undefined
        ? options.filesystemType
        : detectFilesystemTypeForPath(dbPath, {
            platform: effectivePlatform,
            mountInfoContent: options?.mountInfoContent,
          });
    } else {
      this.filesystemType = null;
    }

    this.db = lockAtBegin(keepStatements(keepTextsWhole(new Database(dbPath))));
    this.transcript = new TranscriptProjection(this.db);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (!dbAlreadyExists) {
      this.db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }

    const existingMode = this.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode?.toLowerCase();
    const isExistingWalDb = dbPath !== ':memory:' && (walSidecarExists || (dbAlreadyExists && existingMode === 'wal'));
    const refuseWal =
      dbPath !== ':memory:'
      && effectivePlatform === 'linux'
      && isWalUnsafeFilesystem(this.filesystemType)
      && !isExistingWalDb;

    if (refuseWal) {
      this.db.exec('PRAGMA journal_mode = DELETE;');
    } else if (!isExistingWalDb) {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.journalMode =
      this.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode?.toLowerCase()
      ?? (refuseWal ? 'delete' : 'wal');

    if (effectivePlatform === 'darwin' && this.journalMode === 'wal') {
      this.db.exec('PRAGMA checkpoint_fullfsync = ON;');
      this.checkpointFullfsync = true;
    } else {
      this.checkpointFullfsync = false;
    }

    this.synchronousMode = this.journalMode === 'delete' ? 'FULL' : 'NORMAL';
    this.db.exec(`PRAGMA synchronous = ${this.synchronousMode};`);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    this.isToBeChecked = dbAlreadyExists && !wasClosedAtTheEnd(this.db);
    this.bumpRuntimeEpoch();
    this.initFts5();
    const isRead = dbPath !== ':memory:' && this.journalMode === 'wal';
    this.readWorker = isRead ? new SqliteReadWorkerClient(dbPath) : null;
    const longWorker = isRead ? new SqliteReadWorkerClient(dbPath) : null;
    this.longWorker = longWorker;
    this.moduleWorker = isRead ? new SqliteReadWorkerClient(dbPath) : null;
    this.checkWorker = isRead ? new SqliteReadWorkerClient(dbPath) : null;
    // Without a log nothing can be written while another thread reads the file, so there the start waits for it.
    if (this.isToBeChecked && !isRead) this.noteCheck(quickCheck(this.db));
    this.stepwise = new StepwiseWrites(this.db, () => this.closed, longWorker && {
      syncLog: () => this.inTurn(longWorker, (worker) => worker.syncLog()),
      checkpoint: () => this.inTurn(longWorker, (worker) => worker.checkpoint()),
    });
    this.chatChanges = new ChatChanges(this.db, this.stepwise, (message) => this.applyProjection({ type: 'message.upserted', message }, message.updatedAt));
    this.pluginValues = new PluginValues(this.db, this.stepwise, dbPath === ':memory:' ? undefined : dirname(dbPath), () => this.closed);
    this.toolMemory = new ToolMemory(this.db, this.stepwise);
    this.copiedChat = new CopiedChat(this.db, ASSISTANT_CHAT_ID);
    if (dbPath !== ':memory:') {
      chmodPrivateFile(dbPath);
      chmodPrivateFile(`${dbPath}-wal`);
      chmodPrivateFile(`${dbPath}-shm`);
    }
  }

  getDiagnostics(): EventSinkDiagnostics {
    return {
      journalMode: this.journalMode,
      synchronousMode: this.synchronousMode,
      filesystemType: this.filesystemType,
      runtimeEpoch: this.runtimeEpoch,
      checkpointFullfsync: this.checkpointFullfsync,
      fts5Enabled: this.fts5Enabled,
      integrityWarning: this.integrityWarning,
      isToBeChecked: this.isToBeChecked && this.integrityWarning === null,
    };
  }

  /**
   * Reads the whole file to see whether it is damaged, unless the run before has closed it. That takes a minute for a few
   * GB, so it goes on beside everything else.
   */
  async checkIntegrity(): Promise<void> {
    if (!this.isToBeChecked || !this.checkWorker || this.closed) return;
    try {
      this.noteCheck(await this.checkWorker.quickCheck());
      this.checkWorker.close();
    } catch (err) {
      if (err instanceof SqliteReadWorkerClosedError) return;
      console.error(`[goodvibes:event-sink] The database ${this.db.filename} could not be checked: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Gives back the texts that an earlier version has stored wrong, beside everything else, and says whether there were
   * any. What a stop cuts off goes on at the next start.
   */
  async mendTexts(): Promise<boolean> {
    if (!hasTextsToMend(this.db)) return false;
    try {
      const torn = this.checkWorker ? await this.checkWorker.tornTexts() : tornTexts(this.db);
      await this.stepwise.run(mendTexts(this.db, torn));
      if (!this.isToBeChecked) this.checkWorker?.close();
      return torn.length > 0;
    } catch (err) {
      if (!this.closed && !(err instanceof SqliteReadWorkerClosedError)) {
        console.error(`[goodvibes:event-sink] ${withReason('The texts that were stored wrong could not be mended', err, dirname(this.db.filename))}`);
      }
      return false;
    }
  }

  private noteCheck(found: string): void {
    if (found.toLowerCase() === 'ok') {
      this.isToBeChecked = false;
      return;
    }
    this.integrityWarning = found;
    console.error(`[goodvibes:event-sink] The database ${this.db.filename} is damaged: ${found}`);
  }

  /** The last thing that is written. A database that is damaged, or may be, is looked at again by the next run. */
  private noteClosing(): void {
    if (this.isToBeChecked) return;
    try {
      this.db.query('INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES (?, ?, ?)')
        .run(CLOSED_IN_RUN, this.runtimeEpoch, Date.now());
    } catch {
      // The next run looks at the file then.
    }
  }

  private bumpRuntimeEpoch(): void {
    const now = Date.now();
    this.runtimeEpoch = this.db.transaction(() => {
      this.db.query(`
        INSERT INTO runtime_meta (key, value_int, updated_at)
        VALUES ('runtime_epoch', 1, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_int = runtime_meta.value_int + 1,
          updated_at = excluded.updated_at
      `).run(now);
      const row = this.db.query<{ value_int: number }, []>(
        "SELECT value_int FROM runtime_meta WHERE key = 'runtime_epoch'",
      ).get();
      return row?.value_int ?? 1;
    })();
  }

  private disableBrokenFts5Triggers(): void {
    this.fts5Enabled = false;
    try {
      giveMessageIndexUp(this.db);
    } catch {
      // Best-effort cleanup so writes continue fail-open
    }
  }

  private initFts5(): void {
    try {
      this.fts5Enabled = keepMessageIndex(this.db);
    } catch {
      this.disableBrokenFts5Triggers();
    }
  }

  /** Makes the index of words anew if there is none that holds all messages, beside everything else. Until then a search reads the messages themselves. */
  async fillSearchIndex(): Promise<void> {
    if (this.fts5Enabled) return;
    try {
      await this.stepwise.run(fillMessageIndex(this.db));
      this.fts5Enabled = true;
    } catch (err) {
      if (this.closed) return;
      this.disableBrokenFts5Triggers();
      console.error(`[goodvibes:event-sink] ${withReason('Searches take longer until the index for them can be made', err, dirname(this.db.filename))}`);
    }
  }

  /** Run versioned schema migrations for a given namespace (`'core'`, daemon, or module namespaces). */
  runMigrations(
    namespace: string,
    migrations: readonly SchemaMigrationSpec[],
    opts?: RunSchemaMigrationsOptions,
  ): SchemaMigrationResult {
    return runSchemaMigrations(this.db, namespace, migrations, opts);
  }

  private initSchema(): void {
    runSchemaMigrations(this.db, 'core', CORE_MIGRATIONS);
    runSchemaMigrations(this.db, CLAUDE_COST_MIGRATIONS_NAMESPACE, CLAUDE_COST_MIGRATIONS);
  }

  /** Marks the turns that run now: they end because GoodVibes is stopped, not because it was cut off. */
  markTurnsStopped(): void {
    this.db.query("UPDATE outbox SET payload_json = json_set(payload_json, '$.isStopped', json('true')) WHERE kind = 'run_turn' AND status = 'running'").run();
  }

  /**
   * Recover from an unclean daemon crash:
   * - Emits real domain events (`approval.resolved`, `turn.cancelled`, `session.updated`, `fleet.upserted`)
   *   so cursor-resumable clients synchronize cleanly on reconnect instead of staying stuck in `running`.
   * - Leaves unstarted `pending` outbox rows intact so they execute after restart.
   * - Re-queues prior-epoch `running` outbox rows marked `'replay_safe'` back to `'pending'`.
   * - Fencing: transitions prior-epoch `running` outbox rows marked `'process_bound'` to `'unknown'`
   *   (never blindly replaying side-effecting work whose external outcome is ambiguous).
   */
  recoverInterruptedWork(): {
    readonly recoveredSessions: number;
    readonly recoveredOutbox: number;
    readonly requeuedOutbox: number;
    readonly unknownOutbox: number;
    /** The turns that were running and will not run again by themselves. */
    readonly cutOffTurns: readonly CutOffTurn[];
  } {
    const now = Date.now();
    // Prune any legacy completed outbox rows left from earlier daemon versions.
    this.db.query("DELETE FROM outbox WHERE status = 'done'").run();
    treeDurable.cancelCodemodeRunsInDb(this.db, now);
    const eventsToCommit: Array<{ readonly event: SessionEvent; readonly sessionId?: string | undefined }> = [];
    /** Another machine is at work in this chat, and nothing of that was cut off here. */
    const elsewhere = this.hasSetting(ASSISTANT_ELSEWHERE) ? ASSISTANT_CHAT_ID : undefined;

    const pendingApprovals = this.db.query<
      {
        id: string;
        session_id: string;
        turn_id: string;
        call_id: string;
        tool_name: string;
        risk_class: string;
        summary: string;
        detail: string | null;
        created_at: number;
        extra_json: string | null;
      },
      []
    >("SELECT id, session_id, turn_id, call_id, tool_name, risk_class, summary, detail, created_at, extra_json FROM approvals WHERE status = 'pending'").all().filter(({ session_id: sessionId }) => sessionId !== elsewhere);
    for (const a of pendingApprovals) {
      eventsToCommit.push({
        sessionId: a.session_id,
        event: {
          type: 'approval.resolved',
          approval: {
            id: a.id,
            sessionId: a.session_id,
            turnId: a.turn_id,
            callId: a.call_id,
            toolName: a.tool_name,
            riskClass: a.risk_class as ApprovalRecord['riskClass'],
            summary: a.summary,
            ...(a.detail !== null ? { detail: a.detail } : {}),
            ...readApprovalExtra(a.extra_json),
            status: 'denied',
            decisionReason: STARTED_AGAIN,
            createdAt: a.created_at,
            resolvedAt: now,
          },
        },
      });
    }

    const sessionsWithPendingApproval = new Map<string, string>();
    for (const a of pendingApprovals) {
      const asked = readApprovalExtra(a.extra_json).questions?.map(({ question }) => question) ?? [a.summary];
      const before = sessionsWithPendingApproval.get(a.session_id);
      sessionsWithPendingApproval.set(a.session_id, [...(before === undefined ? [] : [before]), ...asked.map((text) => `"${text}"`)].join(', '));
    }
    const allSessions = this.listSessions().filter(({ id }) => id !== elsewhere);
    const sessionById = new Map<string, SessionRecord>(allSessions.map((s) => [s.id, s]));

    // Preserve unstarted & retry-scheduled `pending` `run_turn` rows (as well as any live
    // current-epoch `running` or prior-epoch `replay_safe` `run_turn` rows that will execute)
    // so daemon restart NEVER cancels queued/retry-backoff turns before `drainOutbox()` claims them.
    const preservedRunTurnRows = this.db.query<{ session_id: string | null; payload_json: string }, [number]>(
      `SELECT session_id, payload_json FROM outbox
       WHERE kind = 'run_turn'
         AND (
           status = 'pending'
           OR (status = 'running' AND owner_epoch >= ?)
           OR (status = 'running' AND replay_class = 'replay_safe')
         )`,
    ).all(this.runtimeEpoch);
    const preservedSessionIds = new Set<string>();
    const preservedTurnKeys = new Set<string>();
    const preservedMessageIds = new Set<string>();
    for (const row of preservedRunTurnRows) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const sessionId = typeof parsed['sessionId'] === 'string' && parsed['sessionId']
        ? parsed['sessionId']
        : (row.session_id ?? '');
      const turnId = typeof parsed['turnId'] === 'string' ? parsed['turnId'] : '';
      const assistantMessageId = typeof parsed['assistantMessageId'] === 'string' ? parsed['assistantMessageId'] : '';
      if (!sessionId || !turnId) continue;
      // A question of earlier work in the chat doesn't keep the next reply from beginning.
      if (pendingApprovals.some((card) => card.session_id === sessionId && card.turn_id === turnId)) continue;
      const sess = sessionById.get(sessionId);
      if (!sess || (sess.status !== 'running' && sess.status !== 'waiting_approval') || sess.activeTurnId !== turnId) continue;
      preservedSessionIds.add(sessionId);
      preservedTurnKeys.add(`${sessionId}:${turnId}`);
      if (assistantMessageId) {
        preservedMessageIds.add(assistantMessageId);
      }
    }

    const stuckSessions = allSessions.filter(
      (s) => (s.status === 'running' || s.status === 'waiting_approval') && !preservedSessionIds.has(s.id),
    );
    const suspendedWithStaleTurn = allSessions.filter(
      (s) => s.status === 'suspended' && s.activeTurnId !== null && !preservedSessionIds.has(s.id),
    );
    const activeTurnBySession = new Map<string, string | null>(stuckSessions.map((s) => [s.id, s.activeTurnId]));
    const cutOffNow = this.db.query<{ payload_json: string }, []>(
      "SELECT payload_json FROM outbox WHERE kind = 'run_turn' AND status = 'running'",
    ).all().flatMap((row): CutOffTurn[] => {
      const payload = parseRunTurn(row.payload_json);
      if (!payload || activeTurnBySession.get(payload.sessionId) !== payload.turnId) return [];
      return [{ ...payload, asked: sessionsWithPendingApproval.get(payload.sessionId) }];
    });
    // With those of an earlier end, when GoodVibes ended again before they went on. Kept before the turns end below.
    const cutOffTurns = [
      ...this.keptCutOffTurns().filter((turn) =>
        (turn.sessionId === elsewhere || sessionById.get(turn.sessionId)?.status === 'idle') && this.endsWithReply(turn)),
      ...cutOffNow,
    ];
    this.keepCutOffTurns(cutOffTurns);
    const streamingMsgs = this.db.query<
      { id: string; session_id: string; turn_id: string | null; content: string },
      []
    >("SELECT id, session_id, turn_id, content FROM messages WHERE delivery_state = 'streaming'").all().filter(({ session_id: sessionId }) => sessionId !== elsewhere);
    const isPreservedStreamingMsg = (m: { readonly id: string; readonly session_id: string; readonly turn_id: string | null }): boolean =>
      preservedMessageIds.has(m.id)
      || (m.turn_id !== null && preservedTurnKeys.has(`${m.session_id}:${m.turn_id}`));
    const interruptedStreamingMsgs = streamingMsgs.filter((m) => !isPreservedStreamingMsg(m));
    const settledSessions = new Set<string>();
    for (const m of interruptedStreamingMsgs) {
      if (m.turn_id) {
        if (activeTurnBySession.get(m.session_id) === m.turn_id) {
          settledSessions.add(m.session_id);
        }
        eventsToCommit.push({
          sessionId: m.session_id,
          event: {
            type: 'turn.cancelled',
            sessionId: m.session_id,
            turnId: m.turn_id,
            assistantMessageId: m.id,
            partialContent: m.content,
            isCutOff: true,
          },
        });
      }
    }

    for (const s of stuckSessions) {
      if (!settledSessions.has(s.id)) {
        eventsToCommit.push({
          sessionId: s.id,
          event: {
            type: 'session.updated',
            session: { ...s, status: 'idle', activeTurnId: null, updatedAt: now },
          },
        });
      }
    }
    for (const s of suspendedWithStaleTurn) {
      eventsToCommit.push({
        sessionId: s.id,
        event: {
          type: 'session.updated',
          session: { ...s, activeTurnId: null, updatedAt: now },
        },
      });
    }

    const runningFleet = this.listFleetNodes().filter((f) => f.status === 'running');
    // A workflow run that goes on says so itself. One that ended up to version 4.4.0 was left as running.
    for (const f of runningFleet) {
      if (f.id.startsWith(WORKFLOW_NODE_PREFIX)) eventsToCommit.push({ event: { type: 'fleet.removed', nodeId: f.id } });
    }
    const stuckFleet = runningFleet.filter(
      (f) => !f.isBackgroundService && !(f.sessionId !== undefined && preservedSessionIds.has(f.sessionId)),
    );
    for (const f of stuckFleet) {
      eventsToCommit.push({
        sessionId: f.sessionId,
        event: {
          type: 'fleet.upserted',
          node: { ...f, status: 'idle', updatedAt: now },
        },
      });
    }

    if (eventsToCommit.length > 0) {
      this.commit(eventsToCommit);
    }

    const cancelMsgStmt = this.db.query(
      "UPDATE messages SET delivery_state = 'cancelled', updated_at = ? WHERE id = ? AND delivery_state = 'streaming'",
    );
    const outboxRecovery = this.db.transaction(() => {
      // Clean only genuinely interrupted streaming messages (including any without a turn_id),
      // NEVER touching preserved pending/retry-scheduled streaming assistant messages.
      for (const m of interruptedStreamingMsgs) {
        cancelMsgStmt.run(now, m.id);
      }
      // Prior-epoch `replay_safe` running rows can be safely re-queued to `pending`
      const requeued = this.db.query(
        "UPDATE outbox SET status = 'pending', next_attempt_at = 0, owner_epoch = NULL, last_error = NULL WHERE status = 'running' AND replay_class = 'replay_safe' AND (owner_epoch IS NULL OR owner_epoch < ?)",
      ).run(this.runtimeEpoch).changes;
      // Prior-epoch `process_bound` running rows transition to `unknown` so external side effects are never blindly replayed
      const unknown = this.db.query(
        "UPDATE outbox SET status = 'unknown', last_error = 'GoodVibes ended in the middle of it, so it is not known whether it went through.' WHERE status = 'running' AND replay_class != 'replay_safe' AND (owner_epoch IS NULL OR owner_epoch < ?)",
      ).run(this.runtimeEpoch).changes;
      this.dropRepliesGoneOnFrom();
      return { requeued, unknown };
    })();

    return {
      recoveredSessions: stuckSessions.length,
      recoveredOutbox: outboxRecovery.requeued + outboxRecovery.unknown,
      requeuedOutbox: outboxRecovery.requeued,
      unknownOutbox: outboxRecovery.unknown,
      cutOffTurns,
    };
  }

  /** The turn that runs in this session, for the machine that goes on with it should this one go off. */
  turnAtWork(sessionId: string): Omit<CutOffTurn, 'asked' | 'on'> | undefined {
    return this.openTurn(sessionId)?.turn;
  }

  /** Whether the turn that this session is at has not begun yet, or waits for its next try. */
  isTurnWaiting(sessionId: string): boolean {
    return this.openTurn(sessionId)?.status === 'pending';
  }

  private openTurn(sessionId: string): { readonly turn: Omit<CutOffTurn, 'asked' | 'on'>; readonly status: string } | undefined {
    const row = this.db.query<{ payload_json: string; status: string }, [string]>(
      "SELECT payload_json, status FROM outbox WHERE kind = 'run_turn' AND session_id = ? AND status IN ('pending', 'running') ORDER BY id DESC LIMIT 1",
    ).get(sessionId);
    const turn = row ? parseRunTurn(row.payload_json) : undefined;
    // One that is left from before another machine went on with it is none of them.
    return row && turn && this.getSession(sessionId)?.activeTurnId === turn.turnId ? { turn, status: row.status } : undefined;
  }

  /**
   * What was at work in this session, on another machine or before a restart, isn't any more: the reply that was being
   * written is cut off, and its cards go. Gives what those have asked. With `isIts` only what that is true for has ended, and
   * what else is at work in the session goes on.
   */
  endWorkOfElsewhere(
    sessionId: string, decisionReason = STARTED_AGAIN, isIts?: (kind: 'card' | 'message', id: string) => boolean,
  ): string | undefined {
    const now = Date.now();
    const cards = this.listApprovals(true).filter((card) => card.sessionId === sessionId && isIts?.('card', card.id) !== false);
    this.commit([
      ...cards.map((approval): CommitEntry => ({
        sessionId, event: { type: 'approval.resolved', approval: { ...approval, status: 'denied', decisionReason, resolvedAt: now } },
      })),
      ...this.listStreamingMessages(sessionId).filter(({ id }) => isIts?.('message', id) !== false).map(({ id, turnId, content }): CommitEntry => ({
        sessionId,
        event: { type: 'turn.cancelled', sessionId, turnId: turnId ?? id, assistantMessageId: id, partialContent: content, isCutOff: true },
      })),
    ]);
    const session = this.getSession(sessionId);
    if (session && !isIts && (session.activeTurnId || session.status === 'running' || session.status === 'waiting_approval')) {
      this.commit([{ sessionId, event: { type: 'session.updated', session: { ...session, status: 'idle', activeTurnId: null, updatedAt: now } } }]);
    }
    return askedWith(cards);
  }

  private keptCutOffTurns(): CutOffTurn[] {
    const kept = this.getSetting<unknown>(CUT_OFF_REPLIES, []);
    return (Array.isArray(kept) ? kept as readonly unknown[] : []).flatMap((value) => {
      const turn = readRunTurn(value);
      if (!turn) return [];
      const { asked, on, isBack } = value as { readonly asked?: unknown; readonly on?: unknown; readonly isBack?: unknown };
      return [{ ...turn, asked: typeof asked === 'string' ? asked : undefined, on: typeof on === 'string' ? on : undefined, isBack: isBack === true }];
    });
  }

  /** One that another machine was at. Should this one end before it goes on here, the next start takes it up. */
  keepCutOffTurn(turn: CutOffTurn): void {
    this.keepCutOffTurns([...this.keptCutOffTurns().filter(({ turnId }) => turnId !== turn.turnId), turn]);
  }

  private keepCutOffTurns(turns: readonly CutOffTurn[]): void {
    if (turns.length > 0) this.setSetting(CUT_OFF_REPLIES, turns);
    else this.deleteSetting(CUT_OFF_REPLIES);
  }

  /** The turn that was cut off goes on, or whoever waits for it knows that it doesn't: no later start takes it up. */
  settleCutOffTurn(turnId: string): void {
    this.keepCutOffTurns(this.keptCutOffTurns().filter((turn) => turn.turnId !== turnId));
  }

  listPermissionRules(): Array<{
    readonly id: string;
    readonly scope: 'once' | 'session' | 'workspace' | 'always';
    readonly sessionId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly matchKey?: string | undefined;
    readonly covers?: string | undefined;
    readonly host?: string | undefined;
    readonly inAdvance?: boolean | undefined;
    readonly action: 'allow' | 'deny';
    readonly createdAt: number;
  }> {
    return this.db.query<
      {
        id: string;
        scope: string;
        session_id: string | null;
        workspace_root: string | null;
        tool_name: string;
        command_prefix: string | null;
        path_prefix: string | null;
        match_key: string | null;
        covers: string | null;
        host: string | null;
        in_advance: number | null;
        action: string;
        created_at: number;
      },
      []
    >('SELECT * FROM permission_rules ORDER BY created_at ASC').all().map((r) => ({
      id: r.id,
      scope: r.scope as 'once' | 'session' | 'workspace' | 'always',
      ...(r.session_id !== null ? { sessionId: r.session_id } : {}),
      ...(r.workspace_root !== null ? { workspaceRoot: r.workspace_root } : {}),
      toolName: r.tool_name,
      ...(r.command_prefix !== null ? { commandPrefix: r.command_prefix } : {}),
      ...(r.path_prefix !== null ? { pathPrefix: r.path_prefix } : {}),
      ...(r.match_key !== null ? { matchKey: r.match_key } : {}),
      ...(r.covers !== null ? { covers: r.covers } : {}),
      ...(r.host !== null ? { host: r.host } : {}),
      ...(r.in_advance ? { inAdvance: true } : {}),
      action: r.action as 'allow' | 'deny',
      createdAt: r.created_at,
    }));
  }

  savePermissionRule(rule: {
    readonly id?: string | undefined;
    readonly scope: string;
    readonly sessionId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly matchKey?: string | undefined;
    readonly covers?: string | undefined;
    readonly host?: string | undefined;
    readonly inAdvance?: boolean | undefined;
    readonly action: 'allow' | 'deny';
    readonly createdAt?: number | undefined;
  }): void {
    const id = rule.id ?? `rule_${randomUUID().slice(0, 10)}`;
    this.db.query(`
      INSERT OR REPLACE INTO permission_rules (id, scope, session_id, workspace_root, tool_name, command_prefix, path_prefix, match_key, covers, host, in_advance, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      rule.scope,
      rule.sessionId ?? null,
      rule.workspaceRoot ?? null,
      rule.toolName,
      rule.commandPrefix ?? null,
      rule.pathPrefix ?? null,
      rule.matchKey ?? null,
      rule.covers ?? null,
      rule.host ?? null,
      rule.inAdvance ? 1 : null,
      rule.action,
      rule.createdAt ?? Date.now(),
    );
  }

  revokePermissionRule(id: string): boolean {
    return this.db.query('DELETE FROM permission_rules WHERE id = ?').run(id).changes > 0;
  }

  listExposures(): Array<{ readonly sessionId: string; readonly surface: string; readonly origin: string; readonly at: number }> {
    return this.db.query<{ session_id: string; surface: string; origin: string; at: number }, []>(
      'SELECT session_id, surface, origin, at FROM session_exposure ORDER BY at ASC',
    ).all().map((r) => ({
      sessionId: r.session_id,
      surface: r.surface,
      origin: r.origin,
      at: r.at,
    }));
  }

  saveExposure(sessionId: string, entry: { readonly surface: string; readonly origin: string; readonly at: number }): void {
    this.db.query(
      'INSERT OR IGNORE INTO session_exposure (session_id, surface, origin, at) VALUES (?, ?, ?, ?)',
    ).run(sessionId, entry.surface, entry.origin, entry.at);
  }

  copySessionExposure(fromSessionId: string, toSessionId: string): void {
    this.db.query(
      'INSERT OR IGNORE INTO session_exposure (session_id, surface, origin, at) SELECT ?, surface, origin, at FROM session_exposure WHERE session_id = ?',
    ).run(toSessionId, fromSessionId);
  }

  clearSessionExposure(sessionId: string): void {
    this.db.query('DELETE FROM session_exposure WHERE session_id = ?').run(sessionId);
  }

  isClosed(): boolean {
    return this.closed;
  }

  isReadWorkerEnabled(): boolean {
    return this.readWorker !== null && !this.closed;
  }

  /** Starts the thread that reads chats for the apps, so that the first one to open doesn't wait for it. */
  startReading(): void {
    this.readWorker?.start();
  }

  /** Whether one of the threads that read has started. */
  isReadWorkerRunning(): boolean {
    return !this.closed && [this.readWorker, this.longWorker, this.moduleWorker].some((worker) => worker?.isRunning() === true);
  }

  setRetentionPolicy(policy: Partial<EventRetentionPolicy>): EventRetentionPolicy {
    this.retentionPolicy = normalizeEventRetentionPolicy(policy, this.dataDir);
    return this.retentionPolicy;
  }

  setSecretValuesProvider(provider: (() => readonly string[]) | undefined): void {
    this.secretValuesProvider = provider;
  }

  getArchivedThroughSeq(): number {
    return readArchivedThroughSeqFromDb(this.db);
  }

  /** One pass after the other. Without an archive to be written, it is done when this returns its promise. */
  async runEventRetentionPass(opts?: {
    readonly nowMs?: number | undefined;
    readonly maxRows?: number | undefined;
    readonly secretValues?: readonly string[] | undefined;
  }): Promise<EventRetentionPassResult> {
    while (this.archiving) await this.archiving;
    if (this.closed) {
      return {
        prunedCount: 0,
        archivedCount: 0,
        archivedThroughSeq: 0,
        skippedActiveTurnCount: 0,
      };
    }
    const worker = this.longWorker;
    const pass = runEventRetentionPass(this.db, this.retentionPolicy, {
      ...(this.dataDir !== undefined ? { dataDir: this.dataDir } : {}),
      ...(opts?.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(opts?.maxRows !== undefined ? { maxRows: opts.maxRows } : {}),
      ...(this.secretValuesProvider !== undefined ? { secretValuesProvider: this.secretValuesProvider } : {}),
      ...(opts?.secretValues !== undefined ? { secretValues: opts.secretValues } : {}),
      readLines: worker ? (seqs, secretValues) => this.inTurn(worker, () => worker.archiveLines(seqs, secretValues)) : undefined,
      isClosed: () => this.closed || worker?.isClosed() === true,
    });
    if (this.retentionPolicy.archiveEnabled) {
      this.archiving = pass.then(() => {}, () => {}).finally(() => { this.archiving = undefined; });
    }
    return pass;
  }

  /** The same for when nobody waits for it. What fails is done by a later pass. */
  private pruneEvents(): void {
    void this.runEventRetentionPass().catch(() => {});
  }

  runIdleMaintenance(opts?: {
    readonly maxVacuumPages?: number | undefined;
    readonly checkpointMode?: 'PASSIVE' | 'RESTART' | undefined;
  }): { readonly vacuumedPages: number; readonly walCheckpointed: boolean } {
    if (this.closed) {
      return { vacuumedPages: 0, walCheckpointed: false };
    }
    this.pruneEvents();

    let vacuumedPages = 0;
    try {
      const autoVacuum = this.db.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()?.auto_vacuum ?? 0;
      if (autoVacuum === 2) {
        const beforeFreelist = this.db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0;
        if (beforeFreelist > 0) {
          const maxPages = Math.max(1, Math.min(100_000, Math.floor(opts?.maxVacuumPages ?? 256)));
          this.db.exec(`PRAGMA incremental_vacuum(${maxPages});`);
          const afterFreelist = this.db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0;
          vacuumedPages = Math.max(0, beforeFreelist - afterFreelist);
        }
      }
    } catch {
      // Ignore incremental_vacuum failure on read-only/constrained handles
    }

    let walCheckpointed = false;
    if (this.journalMode === 'wal') {
      try {
        const mode = opts?.checkpointMode === 'RESTART' ? 'RESTART' : 'PASSIVE';
        const row = this.db.query<{ busy: number; log: number; checkpointed: number }, []>(
          `PRAGMA wal_checkpoint(${mode})`,
        ).get();
        walCheckpointed = row !== null && row !== undefined && row.busy === 0;
      } catch {
        walCheckpointed = false;
      }
    }

    return { vacuumedPages, walCheckpointed };
  }

  close(): void {
    if (this.closed) return;
    try {
      this.flushStreamingDeltas();
    } catch {
      // Best-effort flush; always clear timer and close DB handle to avoid FD leaks
    } finally {
      this.deltaCoalescer.clearTimers();
      this.undelivered.end();
      for (const worker of [this.readWorker, this.longWorker, this.moduleWorker, this.checkWorker]) worker?.close();
      this.noteClosing();
      if (this.journalMode === 'wal') {
        try {
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Best-effort WAL truncate on close (concurrent readers or busy handles may prevent full truncate)
        }
      }
      this.closed = true;
      this.db.close();
    }
  }

  /** Async shutdown that awaits readonly worker DB closure before running `PRAGMA wal_checkpoint(TRUNCATE)`. */
  async closeAsync(workerAckTimeoutMs = 500): Promise<void> {
    if (this.closed) return;
    try {
      this.flushStreamingDeltas();
    } catch {
      // Best-effort flush
    } finally {
      this.deltaCoalescer.clearTimers();
      const haveLetGo = await Promise.all([this.readWorker, this.longWorker, this.moduleWorker, this.checkWorker]
        .map((worker) => worker?.closeAsync(workerAckTimeoutMs) ?? true));
      this.noteClosing();
      if (this.journalMode === 'wal') {
        try {
          // The log can only be emptied when nobody reads from it, and SQLite would wait for that.
          this.db.exec(`PRAGMA wal_checkpoint(${haveLetGo.every(Boolean) ? 'TRUNCATE' : 'PASSIVE'});`);
        } catch {
          // Best-effort WAL truncate on close
        }
      }
      this.closed = true;
      this.db.close();
    }
  }

  /**
   * `keep` stores what follows from an event in one step with the event itself, so that GoodVibes never ends with only
   * one of the two. It commits no events of its own, and nobody else has heard of this one yet. What it changes in memory
   * it takes back with what it gives to `ifUndone`, for an event that could not be stored comes again.
   */
  keepWithEvents(keep: KeepWithEvent): void {
    this.keepers.push(keep);
  }

  private keepWhatFollows(committed: readonly EventEnvelope[]): void {
    for (const { event } of committed) {
      for (const keep of this.keepers) {
        try {
          keep(event, (takeBack) => this.takeBacks.push(takeBack));
        } catch (err) {
          // Anything else takes nothing from the event, as with a subscriber.
          if (canBeStoredLater(err)) throw err;
        }
      }
    }
  }

  subscribe(fn: EventSubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  /** For a subscriber: `told` is called once all others know of this event, and still before anything goes on after it. */
  whenAllTold(told: () => void): void {
    this.onceTold.push(told);
  }

  /** Subscribe to immediate per-token ephemeral streaming deltas (`seq: 0`, with idempotent `offset`). */
  subscribeLiveDelta(fn: EventSubscriber): () => void {
    this.liveDeltaSubscribers.add(fn);
    return () => {
      this.liveDeltaSubscribers.delete(fn);
    };
  }

  setDriverStatuses(statuses: DriverStatusRecord[]): void {
    this.driverStatuses = statuses;
  }

  getDriverStatuses(): DriverStatusRecord[] {
    return this.driverStatuses;
  }

  setFailedModules(modules: FailedModule[]): void {
    this.failedModules = modules;
  }

  setModulesOff(ids: string[]): void {
    this.modulesOff = ids;
  }

  setCopiedHome(copiedHome: CopiedHome | undefined): void {
    this.copiedHome = copiedHome;
  }

  /** GoodVibes was told to end, and still works until something is over: for what it waits, as a sentence. */
  setEndsAfter(waitsFor: string): void {
    this.endsAfter = waitsFor;
  }

  getCurrentSeq(): number {
    return readCurrentSeqFromDb(this.db);
  }

  private emitLiveEnvelope(liveEnv: EventEnvelope): void {
    for (const fn of [...this.liveDeltaSubscribers]) {
      if (!this.liveDeltaSubscribers.has(fn)) continue;
      try { fn(liveEnv); } catch { /* isolate subscriber errors */ }
    }
  }

  /**
   * Stream deltas to live subscribers (`seq: 0` + `offset`) with immediate first-token flush
   * and 16ms / 256-char micro-coalescing, while batching durable SQLite persistence up to
   * 50ms / 512 chars or until the next durable boundary.
   */
  emitStreamingDelta(
    event: Extract<SessionEvent, { type: 'turn.delta' | 'turn.thinking_delta' }>,
    sessionId?: string,
  ): void {
    if (this.closed || !event.delta) return;
    const resolvedSessionId = sessionId ?? event.sessionId;
    this.deltaCoalescer.emit(event, resolvedSessionId, {
      hasLiveSubscribers: () => !this.closed && this.liveDeltaSubscribers.size > 0,
      emitLive: (liveEnv) => this.emitLiveEnvelope(liveEnv),
      onDurableFlushDue: () => {
        this.flushStreamingDeltas([resolvedSessionId]);
      },
    });
  }

  /** Flush any micro-coalesced ephemeral live deltas immediately without forcing a SQLite commit. */
  flushLiveDeltas(): number {
    if (this.closed) return 0;
    return this.deltaCoalescer.flushLive(
      () => !this.closed && this.liveDeltaSubscribers.size > 0,
      (liveEnv) => this.emitLiveEnvelope(liveEnv),
    );
  }

  private purgeSessionDeltaTracking(sessionId: string): void {
    this.deltaCoalescer.purgeSession(sessionId);
  }

  /**
   * Flush all coalesced streaming deltas to live subscribers and SQLite immediately. With `sessionIds`, very long texts
   * of other sessions wait for their own time, because storing a piece of one writes the whole of it.
   */
  flushStreamingDeltas(sessionIds?: ReadonlyArray<string | undefined>): EventEnvelope[] {
    if (this.closed) {
      this.deltaCoalescer.clearTimers();
      return [];
    }
    this.flushLiveDeltas();
    const { keys, entries } = this.deltaCoalescer.collectDurableBatch(sessionIds);
    if (entries.length === 0) {
      this.deltaCoalescer.deleteDurableKeys(keys);
      return [];
    }
    // Clear snapshotKeys right after SQLite tx commits and BEFORE synchronous subscriber fanout
    // so re-entrant subscribers cannot recursively re-commit duplicates or lose newly buffered tokens
    return this.commitRaw(entries, [], () => {
      this.deltaCoalescer.deleteDurableKeys(keys);
    });
  }

  /**
   * Atomically commit a batch of domain events, apply their materialized projections,
   * and enqueue outbox side effects in a single SQLite transaction. `inSameStep` runs in it, after the projections.
   */
  commit(
    entries: ReadonlyArray<CommitEntry>,
    effects: ReadonlyArray<OutboxEffectInput> = [],
    inSameStep?: () => void,
  ): EventEnvelope[] {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    // Flush any buffered streaming deltas first so turn ordering is strictly preserved
    this.flushStreamingDeltas(entries.flatMap(({ event, sessionId }) => (this.isLongTextInTime(event) ? [] : [sessionId ?? inferSessionId(event)])));
    return this.commitRaw(entries, effects, () => {
      for (const { event } of entries) {
        if (event.type === 'turn.completed' || event.type === 'turn.cancelled' || event.type === 'turn.failed') {
          this.deltaCoalescer.clearTurn(event.sessionId, event.turnId, event.assistantMessageId);
        } else if (event.type === 'session.deleted' || event.type === 'session.rewound') {
          this.purgeSessionDeltaTracking(event.sessionId);
        }
      }
    }, inSameStep);
  }

  /** What a very long reply has more than is stored of it need not be stored before this: either it says nothing of the text, or it brings all of it. */
  private isLongTextInTime(event: SessionEvent): boolean {
    if (event.type === 'turn.usage' || event.type === 'fleet.upserted') return true;
    return (event.type === 'turn.completed' || event.type === 'turn.cancelled') && this.deltaCoalescer.unstoredText(event) !== undefined;
  }

  /** The last piece of a very long reply, for those who read the log. The message gets it with the end of the turn. */
  private lastPieceBefore(event: SessionEvent): SessionEvent | undefined {
    if (event.type !== 'turn.completed' && event.type !== 'turn.cancelled') return undefined;
    const piece = this.deltaCoalescer.unstoredText(event);
    if (!piece) return undefined;
    const { sessionId, turnId, assistantMessageId, delta, offset } = piece;
    return { type: 'turn.delta', sessionId, turnId, assistantMessageId, delta, offset };
  }

  /**
   * Atomically enqueue a queued message (including optional attachments persisted in `queued_messages.attachments_json`)
   * in a single SQLite transaction, together with what comes `before` it.
   */
  enqueueQueuedMessage(
    item: QueuedMessageRecord,
    attachments?: readonly AttachmentRecord[] | undefined,
    before: readonly CommitEntry[] = [],
  ): EventEnvelope[] {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    this.flushStreamingDeltas([item.sessionId]);
    const effectiveAttachments = attachments && attachments.length > 0
      ? [...attachments]
      : (item.attachments && item.attachments.length > 0 ? [...item.attachments] : undefined);
    const enrichedItem: QueuedMessageRecord = effectiveAttachments
      ? { ...item, attachments: effectiveAttachments }
      : item;
    return this.commitRaw([...before, { event: { type: 'queue.enqueued', item: enrichedItem }, sessionId: item.sessionId }], []);
  }

  private runTransaction(tx: () => void): void {
    try {
      tx();
    } catch (err) {
      this.transcript.forget();
      for (const takeBack of this.takeBacks.toReversed()) takeBack();
      throw err;
    } finally {
      this.takeBacks.length = 0;
    }
  }

  private commitAtomic(
    build: () => {
      readonly events: ReadonlyArray<{ readonly sessionId: string; readonly event: SessionEvent }>;
    } | null,
  ): EventEnvelope[] {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    this.flushStreamingDeltas();
    const now = Date.now();
    const committed: EventEnvelope[] = [];
    const tx = this.db.transaction(() => {
      const plan = build();
      if (!plan || plan.events.length === 0) return;
      const insertEvent = this.db.query(
        'INSERT INTO events (event_id, ts, session_id, type, payload_json) VALUES (?, ?, ?, ?, ?)',
      );
      let lastSeq = 0;
      for (const entry of plan.events) {
        const eventId = randomUUID();
        const event = withOwnLevels(this.db, entry.event);
        const sessionId = entry.sessionId ?? inferSessionId(event);
        const res = insertEvent.run(eventId, now, sessionId ?? null, event.type, eventToStore(event));
        const seq = Number(res.lastInsertRowid);
        lastSeq = seq;
        this.applyProjection(event, now);
        committed.push({ seq, eventId, ts: now, ...(sessionId !== undefined ? { sessionId } : {}), event });
      }
      this.keepWhatFollows(committed);
      if (lastSeq > 0) persistLastEventSeqInTx(this.db, lastSeq, now);
      this.eventsSincePrune += plan.events.length;
    });
    this.runTransaction(tx);
    this.chatChanges.settleLater();
    if (committed.length === 0) return committed;
    for (const env of committed) {
      if (env.event.type === 'session.deleted' || env.event.type === 'session.rewound') {
        this.purgeSessionDeltaTracking(env.event.sessionId);
      }
    }
    if (this.eventsSincePrune >= 500) {
      this.eventsSincePrune = 0;
      this.pruneEvents();
    }
    this.fanoutEnvelopes(committed);
    return committed;
  }

  private fanoutEnvelopes(committed: readonly EventEnvelope[]): void {
    this.fanoutQueue.push(...committed);
    if (!this.fanningOut) {
      this.fanningOut = true;
      try {
        let head = 0;
        while (head < this.fanoutQueue.length || this.onceTold.length > 0) {
          const env = this.fanoutQueue[head];
          if (!env) {
            try { this.onceTold.shift()!(); } catch { /* it takes nothing from the others */ }
            continue;
          }
          head += 1;
          for (const sub of [...this.subscribers]) {
            if (!this.subscribers.has(sub)) continue;
            try { sub(env); } catch { /* isolate subscriber failure */ }
          }
        }
      } finally {
        this.fanoutQueue.length = 0;
        this.fanningOut = false;
      }
    }
  }

  private commitRaw(
    given: ReadonlyArray<CommitEntry>,
    effects: ReadonlyArray<OutboxEffectInput>,
    onAfterTx?: () => void,
    inTxAfterProjections?: () => void,
  ): EventEnvelope[] {
    const now = Date.now();
    const entries = this.copiedChat.inOrder(given, now);
    const committed: EventEnvelope[] = [];

    const tx = this.db.transaction(() => {
      const insertEvent = this.db.query(
        'INSERT INTO events (event_id, ts, session_id, type, payload_json) VALUES (?, ?, ?, ?, ?)',
      );
      let lastSeq = 0;

      const log = (told: SessionEvent, sessionId: string | undefined, at: number): void => {
        const event = withOwnLevels(this.db, told);
        const eventId = randomUUID();
        const seq = Number(insertEvent.run(eventId, at, sessionId ?? null, event.type, eventToStore(event)).lastInsertRowid);
        lastSeq = seq;
        committed.push({ seq, eventId, ts: at, ...(sessionId !== undefined ? { sessionId } : {}), event });
      };
      const record = (entry: CommitEntry): void => {
        const sessionId = entry.sessionId ?? inferSessionId(entry.event);
        const at = entry.at ?? now;
        const lastPiece = this.lastPieceBefore(entry.event);
        if (lastPiece) log(lastPiece, sessionId, at);
        log(entry.event, sessionId, at);
        this.applyProjection(entry.event, at);
        if (entry.toolOutput !== undefined && entry.event.type === 'turn.tool_result') {
          this.db.query('INSERT OR REPLACE INTO tool_outputs (session_id, turn_id, call_id, body) VALUES (?, ?, ?, ?)')
            .run(entry.event.sessionId, entry.event.turnId, entry.event.callId, Bun.zstdCompressSync(entry.toolOutput));
        }
        const message = this.transcript.replyToHold(entry.event, at);
        if (!message) return;
        record({ event: { type: 'message.upserted', message }, sessionId: message.sessionId, at });
        const session = this.getSession(message.sessionId);
        if (session?.activeLeafId) {
          record({ event: { type: 'session.updated', session: { ...session, activeLeafId: message.id } }, sessionId: session.id, at });
        }
      };
      for (const entry of entries) record(entry);

      inTxAfterProjections?.();
      this.keepWhatFollows(committed);

      if (effects.length > 0) {
        const insertOutbox = this.db.query(
          'INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (?, ?, ?, ?, ?, \'pending\', 0, 0, ?, ?)',
        );
        for (const eff of effects) {
          const maxAttempts = Math.max(1, Math.min(10, Math.floor(eff.maxAttempts ?? 3)));
          const effSessionId = eff.sessionId ?? inferOutboxSessionId(eff.payload);
          const replayClass: OutboxReplayClass = eff.replayClass ?? 'process_bound';
          insertOutbox.run(
            lastSeq,
            eff.kind,
            JSON.stringify(eff.payload),
            effSessionId ?? null,
            replayClass,
            maxAttempts,
            now,
          );
          if (eff.kind === 'run_turn' && effSessionId) this.dropRepliesGoneOnFrom(effSessionId);
        }
      }

      if (lastSeq > 0) {
        persistLastEventSeqInTx(this.db, lastSeq, now);
      }
      this.eventsSincePrune += entries.length;
    });

    if (entries.some(({ event }) => bringsVeryLongText(event))) this.stepwise.runLarge(() => this.runTransaction(tx));
    else this.runTransaction(tx);
    this.chatChanges.settleLater();
    onAfterTx?.();

    // Chunked event-log retention runs off the hot commit transaction so active turns and writes stay fast.
    if (this.eventsSincePrune >= 500) {
      this.eventsSincePrune = 0;
      this.pruneEvents();
    }

    // Deliver committed events in strict monotonic `seq` order even when a subscriber
    // synchronously triggers a nested `commit()` (e.g. `approval.requested` -> `fleet.upserted`).
    this.fanoutEnvelopes(committed);

    return committed;
  }

  private deleteSessionProjections(sessionId: string): void {
    this.db.query('DELETE FROM sessions WHERE id = ?').run(sessionId);
    this.db.query('INSERT OR IGNORE INTO deleted_sessions (id) VALUES (?)').run(sessionId);
    this.db.query('UPDATE sessions SET parent_session_id = NULL WHERE parent_session_id = ?').run(sessionId);
    this.chatChanges.takeOut(sessionId);
    this.db.query('DELETE FROM queued_messages WHERE session_id = ?').run(sessionId);
    this.db.query('DELETE FROM approvals WHERE session_id = ?').run(sessionId);
    this.db.query('DELETE FROM checkpoints WHERE session_id = ?').run(sessionId);
    this.db.query('DELETE FROM fleet_nodes WHERE session_id = ?').run(sessionId);
    this.db.query('DELETE FROM session_exposure WHERE session_id = ?').run(sessionId);
    this.db.query('DELETE FROM permission_rules WHERE session_id = ?').run(sessionId);
    this.db.query('DELETE FROM settings WHERE key = ?').run(`session.overrides.${sessionId}`);
    treeDurable.deleteDurableSessionRowsInDb(this.db, sessionId);
    this.toolMemory.forget(sessionId);
    this.transcript.forget();
    const { changes } = this.db.query(
      'DELETE FROM outbox WHERE session_id = ? OR INSTR(payload_json, ?) > 0',
    ).run(sessionId, `"sessionId":"${sessionId}"`);
    if (changes > 0) this.undelivered.changed();
  }

  private settledParts(
    event: { readonly sessionId: string; readonly turnId: string; readonly assistantMessageId: string },
    final: string,
    now: number,
  ): string | null {
    return this.transcript.settle(event.assistantMessageId, final, now, this.deltaCoalescer.unstoredText(event)?.delta);
  }

  /** Where a turn has this call: a reply that has taken in messages of the user's has several. Else, and without a call, the newest of them. */
  private messageOfCall(sessionId: string, turnId: string, callId?: string): MessageWithCalls | null {
    return this.db.query<MessageWithCalls, [string, string, string]>(`
      SELECT id, tools_json, attachments_json FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'assistant'
      ORDER BY INSTR(COALESCE(tools_json, ''), ?) > 0 DESC, delivery_state = 'streaming' DESC, created_at DESC, rowid DESC LIMIT 1
    `).get(sessionId, turnId, `"callId":${JSON.stringify(callId)}`);
  }

  /** The message that says what a turn has used: the one that is being written, or the one that says it already, or else the newest. */
  private messageWithUsage(sessionId: string, turnId: string): string | undefined {
    return this.db.query<{ id: string }, [string, string]>(`
      SELECT id FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'assistant'
      ORDER BY delivery_state = 'streaming' DESC, usage_json IS NOT NULL DESC, created_at DESC, rowid DESC LIMIT 1
    `).get(sessionId, turnId)?.id;
  }

  /** The calls that went on above the message a reply ended in get no result any more. */
  private endOpenCalls(event: Extract<SessionEvent, { type: 'turn.completed' | 'turn.cancelled' | 'turn.failed' }>, now: number): void {
    const { sessionId, turnId, assistantMessageId } = event;
    const above = this.db.query<{ id: string; tools_json: string }, [string, string, string]>(
      "SELECT id, tools_json FROM messages WHERE session_id = ? AND turn_id = ? AND id <> ? AND role = 'assistant' AND INSTR(tools_json, '\"goesOn\":true') > 0",
    ).all(sessionId, turnId, assistantMessageId);
    for (const { id, tools_json: json } of above) {
      const tools = JSON.parse(json) as ToolActivitySummary[];
      const ended = withoutOpenCalls(tools, now, isEndCutOff(event));
      if (ended !== tools) this.db.query('UPDATE messages SET tools_json = ? WHERE id = ?').run(JSON.stringify(ended), id);
    }
  }

  private addFiles(reply: { readonly id: string; readonly attachments_json: string | null }, files: readonly AttachmentRecord[], now: number): void {
    const earlier = reply.attachments_json ? JSON.parse(reply.attachments_json) as AttachmentRecord[] : undefined;
    this.db.query(`UPDATE messages SET attachments_json = ?, ${CHANGED_WHILE_RUNNING_SQL} WHERE id = ?`)
      .run(JSON.stringify(withToolAttachments(earlier, files)), now, reply.id);
  }

  private applyProjection(event: SessionEvent, now: number): void {
    switch (event.type) {
      case 'project.upserted': {
        const p = event.project;
        this.db.query(`
          INSERT INTO projects (id, name, path, created_at, updated_at, assistant, unlisted)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            path = excluded.path,
            updated_at = excluded.updated_at,
            assistant = excluded.assistant,
            unlisted = excluded.unlisted
        `).run(p.id, p.name, p.path, p.createdAt, p.updatedAt, p.assistant ? 1 : null, p.unlisted ? 1 : null);
        break;
      }
      case 'session.created':
      case 'session.updated': {
        const s = event.session;
        const isNewAgent = event.type === 'session.created' && event.agent;
        if (isNewAgent && !event.isAside && s.parentSessionId) {
          this.transcript.agentStarted(s.parentSessionId, s.id, now);
        }
        this.db.query(`
          INSERT INTO sessions (id, project_id, parent_session_id, title, driver_id, model, options_json, worktree_path, branch_name, active_leaf_id, origin_node_id, lease_fencing_token, status, active_turn_id, last_usage_json, created_at, updated_at, pinned, archived, assistant)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            project_id = excluded.project_id,
            parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
            title = excluded.title,
            driver_id = excluded.driver_id,
            model = excluded.model,
            options_json = excluded.options_json,
            worktree_path = excluded.worktree_path,
            branch_name = excluded.branch_name,
            active_leaf_id = excluded.active_leaf_id,
            origin_node_id = excluded.origin_node_id,
            lease_fencing_token = excluded.lease_fencing_token,
            status = excluded.status,
            active_turn_id = excluded.active_turn_id,
            last_usage_json = COALESCE(excluded.last_usage_json, sessions.last_usage_json),
            updated_at = excluded.updated_at,
            pinned = excluded.pinned,
            archived = excluded.archived,
            assistant = excluded.assistant
        `).run(
          s.id, s.projectId, s.parentSessionId ?? null, s.title, s.driverId, s.model ?? null,
          s.options ? JSON.stringify(s.options) : null, s.worktreePath ?? null, s.branchName ?? null,
          s.activeLeafId ?? null, s.originNodeId ?? null, s.leaseFencingToken ?? null, s.status,
          s.activeTurnId, s.lastUsage !== undefined ? JSON.stringify(s.lastUsage) : null, s.createdAt, s.updatedAt,
          s.pinned ? 1 : null, s.archived ? 1 : null, s.assistant ? 1 : null,
        );
        if (isNewAgent) this.db.query('UPDATE sessions SET is_agent = 1 WHERE id = ?').run(s.id);
        if (s.workspaceRoots !== undefined) {
          treeDurable.syncSessionWorkspacesInDb(this.db, s.id, s.workspaceRoots);
        }
        break;
      }
      case 'session.deleted':
        this.deleteSessionProjections(event.sessionId);
        break;
      case 'session.rewound':
        treeDurable.applySessionRewoundInDb(this.db, event.sessionId, event, now, (messageIds) => this.chatChanges.takeOut(event.sessionId, messageIds));
        this.transcript.forget();
        this.dropRepliesGoneOnFrom(event.sessionId);
        break;
      case 'session.noted':
        this.transcript.addNote(event.note);
        break;
      case 'workflow.updated':
        this.transcript.workflowUpdated(event.sessionId, event.run, now);
        break;
      case 'message.upserted': {
        const m = event.message;
        this.transcript.restarted(m.id);
        this.chatChanges.makeWayFor(m.id);
        this.db.query(`
          INSERT INTO messages (id, session_id, turn_id, parent_id, branch_id, role, content, thinking, driver_id, delivery_state, tools_json, attachments_json, parts_json, usage_json, model, error, is_steered, is_cut_off, own_turn_json, is_summary, is_from_elsewhere, happened_json, unasked_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            turn_id = COALESCE(excluded.turn_id, messages.turn_id),
            driver_id = COALESCE(excluded.driver_id, messages.driver_id),
            is_steered = COALESCE(excluded.is_steered, messages.is_steered),
            is_cut_off = COALESCE(excluded.is_cut_off, messages.is_cut_off),
            own_turn_json = COALESCE(excluded.own_turn_json, messages.own_turn_json),
            happened_json = COALESCE(excluded.happened_json, messages.happened_json),
            unasked_json = COALESCE(excluded.unasked_json, messages.unasked_json),
            parts_json = COALESCE(excluded.parts_json, messages.parts_json),
            usage_json = COALESCE(excluded.usage_json, messages.usage_json),
            model = COALESCE(excluded.model, messages.model),
            error = COALESCE(excluded.error, messages.error),
            parent_id = COALESCE(excluded.parent_id, messages.parent_id),
            branch_id = COALESCE(excluded.branch_id, messages.branch_id),
            content = excluded.content,
            thinking = COALESCE(excluded.thinking, messages.thinking),
            delivery_state = excluded.delivery_state,
            tools_json = excluded.tools_json,
            attachments_json = COALESCE(excluded.attachments_json, messages.attachments_json),
            updated_at = excluded.updated_at
        `).run(
          m.id, m.sessionId, m.turnId ?? null, m.parentId ?? null, m.branchId ?? null, m.role, m.content,
          m.thinking ?? null, m.driverId ?? null, m.deliveryState, m.tools ? JSON.stringify(m.tools) : null,
          m.attachments ? JSON.stringify(m.attachments) : null, m.parts ? JSON.stringify(m.parts) : null,
          m.usage ? JSON.stringify(m.usage) : null, m.model ?? null, m.error ?? null, flag(m.isSteered), flag(m.isCutOff),
          m.ownTurn ? JSON.stringify(m.ownTurn) : null, m.isSummary ? 1 : null, m.isFromElsewhere ? 1 : null,
          m.happened ? JSON.stringify(m.happened) : null, m.unasked ? JSON.stringify(m.unasked) : null, m.createdAt, m.updatedAt,
        );
        break;
      }
      case 'message.moved': {
        const { sessionId, messageId, parentId, at } = event;
        this.db.query('UPDATE messages SET parent_id = (SELECT parent_id FROM messages WHERE id = ?1) WHERE session_id = ?2 AND parent_id = ?1').run(messageId, sessionId);
        this.db.query('UPDATE messages SET parent_id = ?, created_at = ?, updated_at = ? WHERE session_id = ? AND id = ?').run(parentId, at, at, sessionId, messageId);
        this.db.query('UPDATE sessions SET active_leaf_id = ? WHERE id = ? AND active_leaf_id = ?').run(messageId, sessionId, parentId);
        break;
      }
      case 'queue.enqueued': {
        const q = event.item as QueuedMessageWithAttachments;
        // Those from its place on move back for it.
        this.db.query('UPDATE queued_messages SET position = position + 1 WHERE session_id = ? AND position >= ?').run(q.sessionId, q.position);
        const attsJson = Array.isArray(q.attachments) && q.attachments.length > 0 ? JSON.stringify(q.attachments) : null;
        this.db.query(
          'INSERT OR REPLACE INTO queued_messages (id, session_id, content, attachments_json, written_with_json, own_turn_json, happened_json, begins_branch_json, position, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          q.id, q.sessionId, q.content, attsJson, q.writtenWith ? JSON.stringify(q.writtenWith) : null,
          q.ownTurn ? JSON.stringify(q.ownTurn) : null, q.happened ? JSON.stringify(q.happened) : null,
          q.beginsBranch ? JSON.stringify(q.beginsBranch) : null, q.position, q.createdAt,
        );
        break;
      }
      case 'queue.edited':
        if (event.attachments) {
          this.db.query('UPDATE queued_messages SET content = ?, attachments_json = ? WHERE id = ? AND session_id = ?')
            .run(event.content, event.attachments.length > 0 ? JSON.stringify(event.attachments) : null, event.itemId, event.sessionId);
        } else {
          this.db.query('UPDATE queued_messages SET content = ? WHERE id = ? AND session_id = ?')
            .run(event.content, event.itemId, event.sessionId);
        }
        break;
      case 'queue.deleted':
      case 'queue.dequeued':
        this.db.query('DELETE FROM queued_messages WHERE id = ? AND session_id = ?')
          .run(event.itemId, event.sessionId);
        break;
      case 'turn.started': {
        const sessRow = this.db.query<{ status: string }, [string]>('SELECT status FROM sessions WHERE id = ?').get(event.sessionId);
        if (sessRow?.status === 'closed' || sessRow?.status === 'suspended') break;
        const userRow = event.userMessageId
          ? this.db.query<{ id: string; branch_id: string | null; created_at: number }, [string, string]>(
              'SELECT id, branch_id, created_at FROM messages WHERE session_id = ? AND id = ?',
            ).get(event.sessionId, event.userMessageId)
          : null;
        const createdAt = Math.max(now, userRow?.created_at ?? 0);
        const effectiveBranchId = event.branchId ?? userRow?.branch_id ?? null;
        // A reply that begins again stays where it is, and something can stand below it by now.
        const endsBranch = !leadsToLeaf(this.db, event.sessionId, event.assistantMessageId);
        this.db.query(
          "UPDATE sessions SET status = ?1, active_turn_id = ?2, active_leaf_id = CASE WHEN ?7 AND (active_leaf_id IS NOT NULL OR ?3 IS NOT NULL) THEN ?4 ELSE active_leaf_id END, updated_at = ?5 WHERE id = ?6 AND status NOT IN ('closed', 'suspended')",
        ).run('running', event.turnId, effectiveBranchId, event.assistantMessageId, now, event.sessionId, endsBranch ? 1 : 0);
        this.db.query(`
          INSERT INTO messages (id, session_id, turn_id, parent_id, branch_id, role, content, driver_id, delivery_state, tools_json, parts_json, model, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'assistant', '', ?, 'streaming', '[]', '[]', (SELECT model FROM sessions WHERE id = ?), ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            parts_json = excluded.parts_json, model = excluded.model, usage_json = NULL, error = NULL, is_steered = NULL, is_cut_off = NULL, attachments_json = NULL,
            session_id = excluded.session_id, turn_id = excluded.turn_id,
            parent_id = COALESCE(messages.parent_id, excluded.parent_id), branch_id = COALESCE(excluded.branch_id, messages.branch_id),
            role = excluded.role, content = excluded.content, driver_id = excluded.driver_id,
            delivery_state = excluded.delivery_state, tools_json = excluded.tools_json, updated_at = excluded.updated_at
        `).run(event.assistantMessageId, event.sessionId, event.turnId, userRow ? event.userMessageId : null, effectiveBranchId, event.driverId, event.sessionId, createdAt, createdAt);
        this.transcript.restarted(event.assistantMessageId);
        break;
      }
      case 'turn.delta':
        this.transcript.streaming('text', event.assistantMessageId, event.delta, now);
        this.db.query("UPDATE messages SET content = content || ?, updated_at = ? WHERE id = ? AND delivery_state = 'streaming'")
          .run(event.delta, now, event.assistantMessageId);
        break;
      case 'turn.thinking_delta':
        this.transcript.streaming('thinking', event.assistantMessageId, event.delta, now);
        this.db.query("UPDATE messages SET thinking = COALESCE(thinking, '') || ?, updated_at = ? WHERE id = ? AND delivery_state = 'streaming'")
          .run(event.delta, now, event.assistantMessageId);
        break;
      case 'turn.usage':
        if (!event.isOfEarlierTurn) {
          this.db.query('UPDATE sessions SET last_usage_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(event.usage), now, event.sessionId);
        }
        // It counts for the whole turn, so it stands at the message that the reply goes on in.
        this.db.query(`
          UPDATE messages SET usage_json = CASE WHEN id = ?1 THEN ?2 END, model = CASE WHEN id = ?1 THEN COALESCE(?3, model) ELSE model END
          WHERE session_id = ?4 AND turn_id = ?5 AND role = 'assistant' AND (id = ?1 OR usage_json IS NOT NULL)
        `).run(this.messageWithUsage(event.sessionId, event.turnId) ?? null, JSON.stringify(event.usage), event.usage.model ?? null, event.sessionId, event.turnId);
        break;
      case 'turn.tool_call': {
        const msgRow = this.messageOfCall(event.sessionId, event.turnId, event.tool.callId);
        if (msgRow) {
          const tools: ToolActivitySummary[] = msgRow.tools_json ? JSON.parse(msgRow.tools_json) as ToolActivitySummary[] : [];
          const idx = tools.findIndex((t) => t.callId === event.tool.callId);
          if (idx >= 0) tools[idx] = event.tool;
          else tools.push(event.tool);
          this.db.query('UPDATE messages SET tools_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(tools), now, msgRow.id);
          this.transcript.put(msgRow.id, { kind: 'tool', callId: event.tool.callId }, now);
        }
        break;
      }
      case 'turn.tool_progress': {
        const msgRow = this.messageOfCall(event.sessionId, event.turnId, event.callId);
        if (msgRow?.tools_json) {
          const tools = (JSON.parse(msgRow.tools_json) as ToolActivitySummary[])
            .map((tool) => (tool.callId === event.callId && tool.status === 'running' ? withProgress(tool, event.progress, event.since) : tool));
          this.db.query(`UPDATE messages SET tools_json = ?, ${CHANGED_WHILE_RUNNING_SQL} WHERE id = ?`).run(JSON.stringify(tools), now, msgRow.id);
        }
        break;
      }
      case 'turn.tool_result': {
        const msgRow = this.messageOfCall(event.sessionId, event.turnId, event.callId);
        if (msgRow) {
          if (event.attachments) this.addFiles(msgRow, event.attachments, now);
          const tools: ToolActivitySummary[] = msgRow.tools_json ? JSON.parse(msgRow.tools_json) as ToolActivitySummary[] : [];
          const idx = tools.findIndex((t) => t.callId === event.callId);
          if (idx >= 0) {
            tools[idx] = {
              ...withProgress(tools[idx]!),
              status: event.status,
              finishedAt: event.finishedAt,
              ...(event.detail !== undefined ? { detail: event.detail } : {}),
              ...(event.error !== undefined ? { error: event.error } : {}),
              ...(event.output !== undefined ? { output: event.output } : {}),
              ...(event.isCutOff ? { isCutOff: event.isCutOff } : {}),
            };
            this.db.query(`UPDATE messages SET tools_json = ?, ${CHANGED_WHILE_RUNNING_SQL} WHERE id = ?`)
              .run(JSON.stringify(tools), now, msgRow.id);
          }
        }
        break;
      }
      case 'turn.files': {
        const msgRow = this.messageOfCall(event.sessionId, event.turnId);
        if (msgRow) this.addFiles(msgRow, event.attachments, now);
        break;
      }
      case 'turn.completed':
        this.endOpenCalls(event, now);
        this.db.query('UPDATE messages SET parts_json = COALESCE(?, parts_json), content = ?, delivery_state = \'sent\', updated_at = ? WHERE id = ?')
          .run(this.settledParts(event, event.content, now), event.content, now, event.assistantMessageId);
        this.db.query("UPDATE sessions SET status = CASE WHEN status IN ('closed', 'suspended') THEN status ELSE 'idle' END, active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?")
          .run(now, event.sessionId, event.turnId);
        break;
      case 'turn.cancelled':
        this.endOpenCalls(event, now);
        this.db.query('UPDATE messages SET parts_json = COALESCE(?, parts_json), content = ?, delivery_state = \'cancelled\', is_steered = ?, is_cut_off = ?, updated_at = ? WHERE id = ?')
          .run(
            this.settledParts(event, event.partialContent, now), event.partialContent, event.isSteered ? 1 : null, event.isCutOff || event.isPaused ? 1 : null,
            now, event.assistantMessageId,
          );
        this.db.query("UPDATE sessions SET status = CASE WHEN status IN ('closed', 'suspended') THEN status ELSE 'idle' END, active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?")
          .run(now, event.sessionId, event.turnId);
        break;
      case 'turn.failed':
        this.endOpenCalls(event, now);
        this.db.query(
          'UPDATE messages SET parts_json = COALESCE(?, parts_json), error = ?, content = CASE WHEN content = \'\' THEN \'Error: \' || ? WHEN INSTR(content, ?) > 0 THEN content ELSE content || CHAR(10) || CHAR(10) || \'> **Error:** \' || ? END, delivery_state = \'failed\', updated_at = ? WHERE id = ?',
        ).run(this.transcript.settle(event.assistantMessageId, undefined, now), event.error, event.error, event.error, event.error, now, event.assistantMessageId);
        this.db.query("UPDATE sessions SET status = CASE WHEN status IN ('closed', 'suspended') THEN status ELSE 'idle' END, active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?")
          .run(now, event.sessionId, event.turnId);
        break;
      case 'approval.requested':
      case 'approval.resolved': {
        const a = event.approval;
        this.db.query(`
          INSERT INTO approvals (id, session_id, turn_id, call_id, tool_name, risk_class, summary, detail, status, decision_reason, created_at, resolved_at, extra_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            status = excluded.status,
            decision_reason = excluded.decision_reason,
            resolved_at = excluded.resolved_at,
            extra_json = excluded.extra_json
        `).run(
          a.id, a.sessionId, a.turnId, a.callId, a.toolName, a.riskClass, a.summary,
          a.detail ?? null, a.status, a.decisionReason ?? null, a.createdAt, a.resolvedAt ?? null,
          approvalExtraJson(a),
        );
        // Only a card of the running turn holds the session: one asked outside it (after the
        // reply, or from a button) stands beside it, and new messages are not queued behind it.
        if (event.type === 'approval.requested') {
          this.db.query("UPDATE sessions SET status = 'waiting_approval', updated_at = ? WHERE id = ? AND active_turn_id = ? AND status NOT IN ('closed', 'suspended')")
            .run(now, a.sessionId, a.turnId);
        } else {
          const stillPending = this.db.query<{ cnt: number }, [string, string]>(
            "SELECT COUNT(*) AS cnt FROM approvals WHERE session_id = ? AND status = 'pending' AND turn_id = (SELECT active_turn_id FROM sessions WHERE id = ?)",
          ).get(a.sessionId, a.sessionId)?.cnt ?? 0;
          if (stillPending === 0) {
            this.db.query("UPDATE sessions SET status = CASE WHEN active_turn_id IS NOT NULL THEN 'running' ELSE 'idle' END, updated_at = ? WHERE id = ? AND status = 'waiting_approval'")
              .run(now, a.sessionId);
          }
        }
        break;
      }
      case 'checkpoint.created': {
        const c = event.checkpoint;
        this.db.query(
          'INSERT OR REPLACE INTO checkpoints (id, session_id, turn_id, message_id, group_id, repo_path, project_id, ref_name, commit_sha, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(c.id, c.sessionId, c.turnId ?? null, c.messageId ?? null, c.groupId ?? null, c.repoPath ?? null, c.projectId ?? null, c.refName, c.commitSha, c.label, c.createdAt);
        break;
      }
      case 'checkpoints.updated':
        this.db.query("UPDATE checkpoints SET gone = CASE WHEN id IN (SELECT value FROM json_each(?)) THEN NULL ELSE COALESCE(gone, 'cleared') END WHERE session_id = ?")
          .run(JSON.stringify(event.checkpoints.map(({ id }) => id)), event.sessionId);
        break;
      case 'turn.suspended':
        this.db.query("UPDATE sessions SET status = 'suspended', active_turn_id = NULL, updated_at = ? WHERE id = ? AND status != 'closed'")
          .run(now, event.sessionId);
        break;
      case 'turn.resumed':
        this.db.query(
          "UPDATE sessions SET status = CASE WHEN status = 'closed' THEN 'closed' WHEN active_turn_id IS NOT NULL THEN 'running' ELSE 'idle' END, updated_at = ? WHERE id = ?",
        ).run(now, event.sessionId);
        break;
      case 'signal.delivered':
        break;
      case 'secret_prompt.requested':
        this.openSecretPrompts.set(event.prompt.id, event.prompt);
        break;
      case 'secret_prompt.resolved':
        this.openSecretPrompts.delete(event.promptId);
        break;
      case 'approvals.elsewhere':
        this.askedElsewhere = event;
        break;
      case 'fleet.upserted': {
        const f = event.node;
        this.db.query(`
          INSERT INTO fleet_nodes (id, parent_id, session_id, kind, driver_id, label, status, is_background_service, host_node_id, remote_session_id, fencing_token, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            parent_id = excluded.parent_id,
            session_id = excluded.session_id,
            kind = excluded.kind,
            driver_id = excluded.driver_id,
            label = excluded.label,
            status = excluded.status,
            is_background_service = excluded.is_background_service,
            host_node_id = excluded.host_node_id,
            remote_session_id = excluded.remote_session_id,
            fencing_token = excluded.fencing_token,
            updated_at = excluded.updated_at
        `).run(
          f.id, f.parentId ?? null, f.sessionId ?? null, f.kind, f.driverId ?? null,
          f.label, f.status, f.isBackgroundService ? 1 : 0,
          f.hostNodeId ?? null, f.remoteSessionId ?? null, f.fencingToken ?? null,
          f.updatedAt,
        );
        break;
      }
      case 'fleet.removed':
        this.db.query('DELETE FROM fleet_nodes WHERE id = ?').run(event.nodeId);
        break;
      case 'preview.updated':
        this.previewTargets = event.targets;
        break;
      case 'pty.output':
      case 'pty.exited':
      case 'settings.updated':
      case 'settings.program_servers':
      case 'settings.program_accounts':
      case 'settings.driver_statuses':
      case 'settings.failed_modules':
      case 'settings.modules_off':
      case 'settings.copied_home':
      case 'service.ending':
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Outbox & Idempotency
  // -------------------------------------------------------------------------

  enqueueOutboxEffect(effect: OutboxEffectInput, eventSeq?: number): number {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    const now = Date.now();
    const seq = eventSeq ?? this.getCurrentSeq();
    const maxAttempts = Math.max(1, Math.min(10, Math.floor(effect.maxAttempts ?? 3)));
    const sessionId = effect.sessionId ?? inferOutboxSessionId(effect.payload);
    const replayClass: OutboxReplayClass = effect.replayClass ?? 'process_bound';
    const res = this.db.query(
      'INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (?, ?, ?, ?, ?, \'pending\', 0, 0, ?, ?)',
    ).run(seq, effect.kind, JSON.stringify(effect.payload), sessionId ?? null, replayClass, maxAttempts, now);
    return Number(res.lastInsertRowid);
  }

  claimPendingOutbox(limit = 16, now = Date.now(), filter?: OutboxFilter): OutboxRow[] {
    if (this.closed) return [];
    const { sql, params } = outboxFilterSql(filter);
    return this.db.transaction(() => {
      type RawOutboxDbRow = {
        id: number;
        event_seq: number;
        kind: string;
        payload_json: string;
        session_id: string | null;
        replay_class: string | null;
        owner_epoch: number | null;
        attempts: number;
        max_attempts: number;
        next_attempt_at: number;
        last_error: string | null;
      };
      const rows = this.db.query<RawOutboxDbRow, (number | string)[]>(
        `SELECT id, event_seq, kind, payload_json, session_id, replay_class, owner_epoch, attempts, max_attempts, next_attempt_at, last_error FROM outbox WHERE status = 'pending' AND next_attempt_at <= ?${sql} ORDER BY id ASC LIMIT ?`,
      ).all(now, ...params, limit);
      const mark = this.db.query('UPDATE outbox SET status = \'running\', attempts = attempts + 1, owner_epoch = ? WHERE id = ?');
      for (const r of rows) mark.run(this.runtimeEpoch, r.id);
      return rows.map((r) => ({
        id: r.id,
        eventSeq: r.event_seq,
        kind: r.kind,
        payload: JSON.parse(r.payload_json) as Record<string, unknown>,
        ...(r.session_id ? { sessionId: r.session_id } : {}),
        replayClass: normalizeReplayClass(r.replay_class),
        ownerEpoch: this.runtimeEpoch,
        attempts: r.attempts + 1,
        maxAttempts: r.max_attempts,
        nextAttemptAt: r.next_attempt_at,
        ...(r.last_error ? { lastError: r.last_error } : {}),
      }));
    })();
  }

  /** The turns that began by themselves and have not been taken up yet, the oldest first. */
  listWaitingWork(now = Date.now()): readonly { readonly id: number; readonly sessionId: string; readonly turnId: string }[] {
    if (this.closed) return [];
    return this.db.query<{ id: number; sessionId: string; turnId: string }, [number]>(
      `SELECT id, session_id AS sessionId, json_extract(payload_json, '$.turnId') AS turnId FROM outbox WHERE status = 'pending' AND next_attempt_at <= ? AND ${OUTBOX_LINE_SQL} = 'work' ORDER BY id`,
    ).all(now);
  }

  /** Whether the turn a session is at, or waits to begin, began by itself. */
  hasBegunByItself(sessionId: string): boolean {
    if (this.closed) return false;
    return this.db.query<{ line: OutboxLine }, [string]>(
      `SELECT ${OUTBOX_LINE_SQL} AS line FROM outbox WHERE session_id = ? AND kind = 'run_turn' AND status IN ('pending', 'running') ORDER BY id DESC LIMIT 1`,
    ).get(sessionId)?.line === 'work';
  }

  /** Lets the turn of a session begin that waits for a place among those that began by themselves. */
  takeOutOfWorkLine(sessionId: string): boolean {
    if (this.closed) return false;
    return this.db.query(
      `UPDATE outbox SET payload_json = json_remove(payload_json, '$.beganByItself') WHERE session_id = ? AND status = 'pending' AND ${OUTBOX_LINE_SQL} = 'work'`,
    ).run(sessionId).changes > 0;
  }

  /**
   * A reply that failed or was cut off is done again only while its chat ends with it. Once the chat has gone on, it
   * isn't among what wasn't done any more. For one chat, or for all.
   */
  private dropRepliesGoneOnFrom(sessionId?: string): void {
    const rows = this.db.query<{ id: number; payload_json: string }, string[]>(
      `SELECT id, payload_json FROM outbox WHERE kind = 'run_turn' AND status IN ('unknown', 'dead_letter')${sessionId === undefined ? '' : ' AND session_id = ?'}`,
    ).all(...(sessionId === undefined ? [] : [sessionId])).filter(({ payload_json: payload }) => {
      const turn = parseRunTurn(payload);
      return turn !== undefined && !this.endsWithReply(turn);
    });
    for (const { id } of rows) this.db.query('DELETE FROM outbox WHERE id = ?').run(id);
    if (rows.length > 0) this.undelivered.changed();
  }

  markOutboxDone(id: number): void {
    if (this.closed) return;
    this.db.query('DELETE FROM outbox WHERE id = ?').run(id);
  }

  deadLetterOutbox(id: number, error: string, now = Date.now()): void {
    if (this.closed) return;
    this.db.query(
      'UPDATE outbox SET status = \'dead_letter\', last_error = ?, dead_lettered_at = ? WHERE id = ?',
    ).run(error, now, id);
    this.undelivered.changed();
  }

  /**
   * Puts something among what failed for good that was tried elsewhere, so that the person finds it there and can have it
   * tried again. It takes the place of an earlier one with the same reason and the same value in the field `sameIn`.
   */
  addDeadLetter({ kind, payload, error, attempts, sameIn }: {
    readonly kind: string;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly error: string;
    readonly attempts: number;
    readonly sameIn: string;
  }, now = Date.now()): void {
    if (this.closed) return;
    const same = payload[sameIn];
    this.db.transaction(() => {
      this.db.query("DELETE FROM outbox WHERE status = 'dead_letter' AND kind = ? AND last_error = ? AND json_extract(payload_json, ?) = ?")
        .run(kind, error, `$.${sameIn}`, typeof same === 'string' ? same : null);
      this.db.query(`INSERT INTO outbox (event_seq, kind, payload_json, status, attempts, max_attempts, last_error, dead_lettered_at, created_at)
        VALUES (?, ?, ?, 'dead_letter', ?, ?, ?, ?, ?)`).run(this.getCurrentSeq(), kind, JSON.stringify(payload), attempts, attempts, error, now, now);
    })();
    this.undelivered.changed();
  }

  /**
   * Schedule an exponential-backoff retry if attempts remain, otherwise transition
   * the outbox row cleanly to `dead_letter` for inspection/manual replay.
   */
  retryOrDeadLetterOutbox(
    id: number,
    error: string,
    backoffMs: number,
    now = Date.now(),
  ): { readonly status: 'pending' | 'dead_letter'; readonly nextAttemptAt?: number | undefined } {
    if (this.closed) return { status: 'dead_letter' as const };
    return this.db.transaction(() => {
      const row = this.db.query<{ attempts: number; max_attempts: number }, [number]>(
        'SELECT attempts, max_attempts FROM outbox WHERE id = ?',
      ).get(id);
      if (!row) return { status: 'dead_letter' as const };
      if (row.attempts >= row.max_attempts) {
        this.db.query(
          'UPDATE outbox SET status = \'dead_letter\', last_error = ?, dead_lettered_at = ? WHERE id = ?',
        ).run(error, now, id);
        this.undelivered.changed();
        return { status: 'dead_letter' as const };
      }
      const nextAttemptAt = now + Math.max(0, Math.floor(backoffMs));
      this.db.query(
        'UPDATE outbox SET status = \'pending\', next_attempt_at = ?, last_error = ? WHERE id = ?',
      ).run(nextAttemptAt, error, id);
      return { status: 'pending' as const, nextAttemptAt };
    })();
  }

  getNextOutboxDelayMs(now = Date.now(), filter?: OutboxFilter): number | null {
    if (this.closed) return null;
    const { sql, params } = outboxFilterSql(filter);
    const row = this.db.query<{ next_at: number | null }, string[]>(
      `SELECT MIN(next_attempt_at) AS next_at FROM outbox WHERE status = 'pending'${sql}`,
    ).get(...params);
    if (!row || row.next_at === null) return null;
    return Math.max(0, row.next_at - now);
  }

  listDeadLetterOutbox(limit = 50): readonly OutboxRow[] {
    return this.pageOfOutbox('dead_letter', limit).rows;
  }

  /**
   * A page of what failed for good, the last one first, or of what a restart left unknown, the first one first. The
   * cursor names the last row of the page before, which need not be in the list any more.
   */
  pageOfOutbox(status: 'dead_letter' | 'unknown', limit = 50, cursor = ''): OutboxPage {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    const [at, after] = cursor.split('.').map(Number);
    const isUnknown = status === 'unknown';
    const found = this.db.query<
      {
        id: number;
        event_seq: number;
        kind: string;
        payload_json: string;
        session_id: string | null;
        replay_class: string | null;
        owner_epoch: number | null;
        attempts: number;
        max_attempts: number;
        next_attempt_at: number;
        last_error: string | null;
        dead_lettered_at: number | null;
      },
      [string, number, number, number]
    >(`
      SELECT id, event_seq, kind, payload_json, session_id, replay_class, owner_epoch, attempts, max_attempts, next_attempt_at, last_error, dead_lettered_at
      FROM outbox WHERE status = ? AND ${isUnknown
        ? '(0, id) > (?, ?) ORDER BY id'
        : '(COALESCE(dead_lettered_at, 0), id) < (?, ?) ORDER BY COALESCE(dead_lettered_at, 0) DESC, id DESC'}
      LIMIT ?
    `).all(status, cursor ? at! : isUnknown ? 0 : Number.MAX_SAFE_INTEGER, cursor ? after! : 0, clamped + 1);
    const last = found.length > clamped ? found[clamped - 1] : undefined;
    const { total } = this.db.query<{ total: number }, [string]>('SELECT COUNT(*) AS total FROM outbox WHERE status = ?').get(status)!;
    return {
      total,
      ...(last ? { nextCursor: `${isUnknown ? 0 : last.dead_lettered_at ?? 0}.${last.id}` } : {}),
      rows: found.slice(0, clamped).map((r) => ({
        id: r.id,
        eventSeq: r.event_seq,
        kind: r.kind,
        payload: JSON.parse(r.payload_json) as Record<string, unknown>,
        ...(r.session_id ? { sessionId: r.session_id } : {}),
        replayClass: normalizeReplayClass(r.replay_class),
        ...(r.owner_epoch !== null ? { ownerEpoch: r.owner_epoch } : {}),
        attempts: r.attempts,
        maxAttempts: r.max_attempts,
        nextAttemptAt: r.next_attempt_at,
        ...(r.last_error ? { lastError: r.last_error } : {}),
        ...(r.dead_lettered_at !== null ? { deadLetteredAt: r.dead_lettered_at } : {}),
      })),
    };
  }

  /** List `process_bound` outbox rows whose prior-epoch execution outcome is unknown after an unclean restart. */
  listUnknownOutboxRows(limit = 50): readonly OutboxRow[] {
    return this.pageOfOutbox('unknown', limit).rows;
  }

  /** Explicitly resolve an `'unknown'` outbox row by either re-queuing it or abandoning it permanently. One that failed for good can be abandoned, too. */
  resolveUnknownOutboxRow(id: number, resolution: 'requeue' | 'abandon'): boolean {
    if (this.closed) return false;
    if (resolution === 'abandon') {
      const res = this.db.query(`
        UPDATE outbox SET status = 'abandoned', owner_epoch = NULL, payload_json = '{}', last_error = CASE status
          WHEN 'unknown' THEN 'You dropped it without knowing whether it went through.' ELSE 'You dropped it after it failed at every try.' END
        WHERE id = ? AND status IN ('unknown', 'dead_letter')
      `).run(id);
      if (res.changes > 0) {
        this.db.query(
          "DELETE FROM outbox WHERE status = 'abandoned' AND id NOT IN (SELECT id FROM outbox WHERE status = 'abandoned' ORDER BY id DESC LIMIT 200)",
        ).run();
        this.undelivered.changed();
      }
      return res.changes > 0;
    }
    return this.requeueOutboxRowFromStatus(id, 'unknown');
  }

  /** Reset a partial streaming assistant message before an outbox retry attempt so attempt 2 starts cleanly. */
  resetAssistantMessageForRetry(
    sessionId: string,
    turnId: string,
    userMessageId: string,
    assistantMessageId: string,
    driverId: SessionRecord['driverId'],
  ): void {
    if (this.closed) return;
    const sess = this.getSession(sessionId);
    if (!sess || sess.status === 'closed' || sess.status === 'suspended') return;
    this.flushStreamingDeltas([sessionId]);
    this.deltaCoalescer.clearTurn(sessionId, turnId, assistantMessageId);
    this.commit([this.turnRestarted({ sessionId, turnId, userMessageId, assistantMessageId, driverId })]);
    this.db.query("UPDATE messages SET content = '', thinking = NULL, tools_json = '[]', parts_json = '[]', error = NULL, delivery_state = 'streaming', updated_at = ? WHERE id = ?")
      .run(Date.now(), assistantMessageId);
  }

  /** A turn that runs again. Its reply stays on its branch. */
  private turnRestarted(turn: StartedTurn): CommitEntry {
    const branchId = this.getMessage(turn.userMessageId)?.branchId;
    return { sessionId: turn.sessionId, event: { type: 'turn.started', ...turn, ...(branchId ? { branchId } : {}) } };
  }

  requeueDeadLetterOutbox(id: number): boolean {
    return this.requeueOutboxRowFromStatus(id, 'dead_letter');
  }

  private requeueOutboxRowFromStatus(id: number, expectedStatus: 'dead_letter' | 'unknown'): boolean {
    if (this.closed) return false;
    let turnRestartInfo: StartedTurn | null = null;
    const ok = this.db.transaction(() => {
      const row = this.db.query<{ kind: string; payload_json: string }, [number, string]>(
        'SELECT kind, payload_json FROM outbox WHERE id = ? AND status = ?',
      ).get(id, expectedStatus);
      if (!row) return false;
      if (row.kind === 'run_turn') {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '';
        const turnId = typeof payload['turnId'] === 'string' ? payload['turnId'] : '';
        const userMessageId = typeof payload['userMessageId'] === 'string' ? payload['userMessageId'] : '';
        const assistantMessageId = typeof payload['assistantMessageId'] === 'string' ? payload['assistantMessageId'] : '';
        if (!sessionId || !turnId) return false;
        const sess = this.db.query<{ status: string; active_turn_id: string | null; driver_id: string }, [string]>(
          'SELECT status, active_turn_id, driver_id FROM sessions WHERE id = ?',
        ).get(sessionId);
        // Refuse requeue if session was deleted, closed, suspended, or is busy running a different turn
        if (!sess || sess.status === 'closed' || sess.status === 'suspended' || (sess.active_turn_id !== null && sess.active_turn_id !== turnId)) {
          return false;
        }
        const now = Date.now();
        this.db.query(
          'UPDATE sessions SET status = \'running\', active_turn_id = ?, updated_at = ? WHERE id = ?',
        ).run(turnId, now, sessionId);
        if (assistantMessageId) {
          this.db.query(
            "UPDATE messages SET content = '', thinking = NULL, tools_json = '[]', parts_json = '[]', error = NULL, delivery_state = 'streaming', updated_at = ? WHERE id = ?",
          ).run(now, assistantMessageId);
          this.transcript.restarted(assistantMessageId);
          this.deltaCoalescer.clearTurn(sessionId, turnId, assistantMessageId);
          turnRestartInfo = {
            sessionId,
            turnId,
            userMessageId,
            assistantMessageId,
            driverId: sess.driver_id as SessionRecord['driverId'],
          };
        }
      }
      const res = this.db.query(
        'UPDATE outbox SET status = \'pending\', attempts = 0, next_attempt_at = 0, owner_epoch = NULL, last_error = NULL, dead_lettered_at = NULL WHERE id = ? AND status = ?',
      ).run(id, expectedStatus);
      return res.changes > 0;
    })();
    if (ok) this.undelivered.changed();
    if (ok && turnRestartInfo) {
      this.commit([this.turnRestarted(turnRestartInfo as StartedTurn)]);
    }
    return ok;
  }

  /** What is known of a call made with this key: its answer as JSON, or '' when it was done but its answer is not kept. */
  getIdempotentResponse(key: string, method: string): string | undefined {
    return this.db.query<{ response_json: string }, [string, string, number]>(
      'SELECT response_json FROM idempotency WHERE key = ? AND method = ? AND created_at >= ?',
    ).get(key, method, Date.now() - 24 * 60 * 60 * 1000)?.response_json;
  }

  /** Keeps that a call was done, with its answer as JSON, or '' for one that must not be written down. */
  saveIdempotentResponse(key: string, method: string, response: string): void {
    const now = Date.now();
    this.db.transaction(() => {
      this.db.query('INSERT OR REPLACE INTO idempotency (key, method, response_json, created_at) VALUES (?, ?, ?, ?)')
        .run(key, method, response, now);
      this.db.query('DELETE FROM idempotency WHERE created_at < ?').run(now - 24 * 60 * 60 * 1000);
      // Of the older ones the last 512, so that they stay few. A call can still come again as long as a client repeats it.
      this.db.query(
        'DELETE FROM idempotency WHERE created_at < ? AND rowid IN (SELECT rowid FROM idempotency ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 512)',
      ).run(now - 2 * RPC_RESEND_WITHIN_MS);
    })();
  }

  /** Whether the last card of a session was refused, or still open when GoodVibes ended. */
  isLastApprovalDenied(sessionId: string): boolean {
    return this.db.query<{ status: string }, [string]>(
      'SELECT status FROM approvals WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
    ).get(sessionId)?.status === 'denied';
  }

  /** Whether the user has written into the reply of this turn since a card of it came that was still open when GoodVibes ended. */
  hasWrittenSinceOpenCard({ sessionId, turnId }: Pick<CutOffTurn, 'sessionId' | 'turnId'>): boolean {
    return this.db.query<{ found: number }, [string, string, string]>(`
      SELECT 1 AS found FROM messages m
      WHERE m.session_id = ?1 AND m.turn_id = ?2 AND m.role = 'user' AND m.happened_json IS NULL
        AND m.rowid > (SELECT MIN(rowid) FROM messages WHERE session_id = ?1 AND turn_id = ?2)
        AND m.created_at >= (
          SELECT MIN(created_at) FROM approvals WHERE session_id = ?1 AND turn_id = ?2 AND (status = 'pending' OR decision_reason = ?3)
        ) LIMIT 1
    `).get(sessionId, turnId, STARTED_AGAIN) !== null;
  }

  getApproval(approvalId: string): ApprovalRecord | undefined {
    const r = this.db.query<
      {
        id: string;
        session_id: string;
        turn_id: string;
        call_id: string;
        tool_name: string;
        risk_class: string;
        summary: string;
        detail: string | null;
        status: string;
        decision_reason: string | null;
        created_at: number;
        resolved_at: number | null;
        extra_json: string | null;
      },
      [string]
    >('SELECT * FROM approvals WHERE id = ?').get(approvalId);
    if (!r) return undefined;
    return {
      id: r.id,
      sessionId: r.session_id,
      turnId: r.turn_id,
      callId: r.call_id,
      toolName: r.tool_name,
      riskClass: r.risk_class as ApprovalRecord['riskClass'],
      summary: r.summary,
      ...(r.detail !== null ? { detail: r.detail } : {}),
      ...readApprovalExtra(r.extra_json),
      status: r.status as ApprovalRecord['status'],
      ...(r.decision_reason !== null ? { decisionReason: r.decision_reason } : {}),
      createdAt: r.created_at,
      ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {}),
    };
  }

  /** Cross-session search over session titles and FTS5-indexed message content (with fail-open substring fallback). */
  searchSessionsAndMessages(query: string, limit = 50): {
    readonly sessions: SessionRecord[];
    readonly messages: Array<{ readonly sessionId: string; readonly sessionTitle: string; readonly message: MessageRecord }>;
  } {
    this.flushStreamingDeltas([]);
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const trimmed = query.trim();
    const needle = trimmed.toLowerCase();
    if (!needle) return { sessions: this.listSessions().slice(0, clamped), messages: [] };
    const titles = this.db.query<{ id: string; title: string }, []>('SELECT id, title FROM sessions ORDER BY updated_at DESC').all();
    const sessions = sessionsWithTitle(titles, trimmed, clamped).flatMap((id) => this.getSession(id) ?? []);

    type SearchMsgRow = treeDurable.RawMessageRowWithTree & { readonly session_title: string };

    const runFallbackScan = (): SearchMsgRow[] => this.db.query<SearchMsgRow, [string, number]>(`
      SELECT m.*, s.title AS session_title
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      WHERE INSTR(LOWER(m.content), ?) > 0
      ORDER BY m.created_at DESC
      LIMIT ?
    `).all(needle, clamped);

    let msgRows: SearchMsgRow[] = [];
    const ftsQuery = this.fts5Enabled ? buildFts5MatchQuery(trimmed, wordsOf(this.db, 'messages_fts')) : null;
    if (ftsQuery !== null) {
      try {
        msgRows = this.db.query<SearchMsgRow, [string, number]>(`
          SELECT m.*, s.title AS session_title
          FROM messages_fts
          JOIN messages m ON m.rowid = messages_fts.rowid AND m.id = messages_fts.message_id
          JOIN sessions s ON s.id = m.session_id
          WHERE messages_fts MATCH ?
          ORDER BY bm25(messages_fts) ASC, m.created_at DESC
          LIMIT ?
        `).all(ftsQuery, clamped);
        // The index doesn't hold the words of these, so they are read themselves, one at a time.
        const tokens = foldedSearchTerms(trimmed).filter((tok) => /[\p{L}\p{N}]/u.test(tok));
        const unindexed = msgRows.length < clamped ? this.db.query<{ row: number }, []>(UNINDEXED_ROWS).all() : [];
        const readRow = this.db.query<SearchMsgRow, [number]>(
          'SELECT m.*, s.title AS session_title FROM messages m JOIN sessions s ON s.id = m.session_id WHERE m.rowid = ?',
        );
        for (const { row } of unindexed) {
          if (msgRows.length >= clamped) break;
          const message = readRow.get(row);
          if (message && holdsEveryTerm(foldSearchText(message.content), tokens)) msgRows.push(message);
        }
      } catch (err) {
        // Only permanently disable FTS5 and drop sync triggers on actual virtual-table
        // absence or structural corruption; query/syntax errors fall back for this single
        // query without mutating daemon or DB FTS5 state.
        if (isFts5StructuralCorruptionError(err)) this.disableBrokenFts5Triggers();
        msgRows = runFallbackScan();
      }
    } else {
      msgRows = runFallbackScan();
    }

    const messages = msgRows.map((r) => ({
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      message: treeDurable.rowToMessageWithTree(r),
    }));
    return { sessions, messages };
  }

  private get treeDurableBridge(): treeDurable.SessionTreeAndDurableBridge {
    return {
      db: this.db,
      flushStreamingDeltas: () => { this.flushStreamingDeltas(); },
      purgeSessionDeltaTracking: (sessionId) => { this.purgeSessionDeltaTracking(sessionId); },
      getSession: (sessionId) => this.getSession(sessionId),
      commitAtomic: (build) => { this.commitAtomic(build); },
    };
  }

  /** Rewind a session's messages (tree-aware when branches exist), or clear all messages when `upToMessageId` is `null`. */
  rewindSessionMessages(sessionId: string, upToMessageId: string | null): number {
    return treeDurable.rewindSessionMessagesWithBridge(this.treeDurableBridge, sessionId, upToMessageId);
  }

  /** The same as part of a commit that does more in the one step. */
  rewindEntry(sessionId: string, upToMessageId: string | null): CommitEntry {
    return treeDurable.rewindEntryWithBridge(this.treeDurableBridge, sessionId, upToMessageId);
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  getSetting<T>(key: string, fallback: T): T {
    const ofRun = this.settingOfRun(key);
    if (ofRun !== undefined) return ofRun === null ? fallback : JSON.parse(ofRun) as T;
    const row = this.db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(key);
    return row ? (JSON.parse(row.value_json) as T) : fallback;
  }

  hasSetting(key: string): boolean {
    const ofRun = this.settingOfRun(key);
    if (ofRun !== undefined) return ofRun !== null;
    const row = this.db.query<{ key: string }, [string]>('SELECT key FROM settings WHERE key = ?').get(key);
    return Boolean(row);
  }

  /** What the run this is done for has in front of the stored setting, as JSON. */
  private settingOfRun(key: string): string | null | undefined {
    const own = settingsOfRun()?.get(key);
    if (own !== undefined || this.runsWithSettings.size === 0 || !countsForAll(key)) return own;
    return [...this.runsWithSettings].findLast((run) => run.get(key) !== undefined)?.get(key);
  }

  /** The settings whose names begin so, by the rest of the name. */
  settingsBelow(prefix: string): ReadonlyMap<string, unknown> {
    const rows = this.db
      .query<{ key: string; value_json: string }, [string, string]>('SELECT key, value_json FROM settings WHERE key > ? AND key < ?')
      .all(prefix, `${prefix}\u{10FFFF}`);
    return new Map(rows.map((row) => [row.key.slice(prefix.length), JSON.parse(row.value_json) as unknown]));
  }

  setSetting(key: string, value: unknown): void {
    this.db.query('INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(value), Date.now());
    this.dropFromRuns(key);
  }

  deleteSetting(key: string): boolean {
    const { changes } = this.db.query('DELETE FROM settings WHERE key = ?').run(key);
    this.dropFromRuns(key);
    return changes > 0;
  }

  /** What was chosen just now comes before what a run was started with. */
  private dropFromRuns(key: string): void {
    settingsOfRun()?.drop(key);
    if (countsForAll(key)) for (const run of this.runsWithSettings) run.drop(key);
  }

  // -------------------------------------------------------------------------
  // Queries & Snapshots
  // -------------------------------------------------------------------------

  readEventsSince(sinceSeq: number, sessionId?: string, mostMissed?: number): ReadEventsSinceResult {
    this.flushStreamingDeltas();
    return readEventsSince(this.db, sinceSeq, sessionId, mostMissed);
  }

  /** The turn that went on with one a pause had cut off, as far as the events of that time are still kept. */
  turnResumedFrom(sessionId: string, turnId: string): string | undefined {
    return this.db.query<{ turnId: string }, [string, string]>(
      "SELECT json_extract(payload_json, '$.turnId') AS turnId FROM events WHERE session_id = ? AND type = 'turn.started' AND json_extract(payload_json, '$.goesOnFrom') = ? ORDER BY seq DESC LIMIT 1",
    ).get(sessionId, turnId)?.turnId;
  }

  /** Whether the end of GoodVibes cut a turn off, as far as the events of that time are still kept. */
  wasCutOff(sessionId: string, turnId: string): boolean {
    return this.db.query<{ isCutOff: number | null }, [string, string]>(
      "SELECT json_extract(payload_json, '$.isCutOff') AS isCutOff FROM events WHERE session_id = ? AND type = 'turn.cancelled' AND json_extract(payload_json, '$.turnId') = ? ORDER BY seq DESC LIMIT 1",
    ).get(sessionId, turnId)?.isCutOff === 1;
  }

  /** Whether a turn failed only because its model gave no answer (`isUnanswered`), as far as the events of that time are still kept. */
  wasUnanswered(sessionId: string, turnId: string): boolean {
    return this.db.query<{ isUnanswered: number | null }, [string, string]>(
      "SELECT json_extract(payload_json, '$.isUnanswered') AS isUnanswered FROM events WHERE session_id = ? AND type = 'turn.failed' AND json_extract(payload_json, '$.turnId') = ? ORDER BY seq DESC LIMIT 1",
    ).get(sessionId, turnId)?.isUnanswered === 1;
  }

  /** The reply of a turn, also when it is on another branch than the one the session shows. */
  replyOfTurn(sessionId: string, turnId: string): MessageRecord | undefined {
    const found = this.db.query<{ id: string }, [string, string]>(
      "SELECT id FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1",
    ).get(sessionId, turnId);
    return found ? this.getMessage(found.id) : undefined;
  }

  /** The messages the reply of a turn is written in, in their order: one that something was written into or beside goes on in one more below that. */
  partsOfReply(sessionId: string, turnId: string): MessageRecord[] {
    this.flushStreamingDeltas([sessionId]);
    return this.db.query<treeDurable.RawMessageRowWithTree, [string, string]>(
      "SELECT * FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'assistant' ORDER BY created_at, rowid",
    ).all(sessionId, turnId).map(treeDurable.rowToMessageWithTree);
  }

  hasSeveralParts(sessionId: string, turnId: string): boolean {
    return this.db.query<{ count: number }, [string, string]>(
      "SELECT COUNT(*) AS count FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'assistant'",
    ).get(sessionId, turnId)!.count > 1;
  }

  /** All that the reply of a turn says, without the reasons why a request in it got no answer. */
  textOfReply(sessionId: string, turnId: string): string {
    return this.partsOfReply(sessionId, turnId).map(writtenOf).filter((text) => text.trim()).join('\n\n');
  }

  /** What was first sent after a reply, and not into it. */
  sentAfter({ sessionId, id, turnId }: Pick<MessageRecord, 'sessionId' | 'id' | 'turnId'>): MessageRecord | undefined {
    const next = this.db.query<{ id: string; turnId: string | null; isUnasked: number }, [string, string]>(`
      SELECT id, turn_id AS turnId, unasked_json IS NOT NULL AS isUnasked FROM messages
      WHERE session_id = ? AND parent_id = ? AND (role = 'user' OR unasked_json IS NOT NULL) ORDER BY created_at, rowid LIMIT 1
    `);
    let found = next.get(sessionId, id);
    // GoodVibes can have ended before the reply took it in, and the assistant can have written something by itself in between.
    while (found && (found.isUnasked === 1 || (found.turnId !== null && found.turnId === turnId))) found = next.get(sessionId, found.id);
    return found ? this.getMessage(found.id) : undefined;
  }

  /** The projects of the user, the last changed first. The folder of the assistant is none of them; `getProject` finds it. */
  listProjects(): ProjectRecord[] {
    return this.allProjects().filter(({ assistant }) => !assistant);
  }

  /** With the folder of the assistant, which is marked. */
  allProjects(): ProjectRecord[] {
    return this.db.query<ProjectRow, []>(SELECT_ALL_PROJECTS).all().map(rowToProject);
  }

  /** The project a chat belongs to, also that of the assistant. */
  getProject(id: string): ProjectRecord | undefined {
    const row = this.db.query<ProjectRow, [string]>('SELECT * FROM projects WHERE id = ?').get(id);
    return row ? rowToProject(row) : undefined;
  }

  listSessions(): SessionRecord[] {
    const wsBySession = treeDurable.listAllSessionWorkspacesBySessionInDb(this.db);
    return this.db.query<RawSessionRow, []>(`${SELECT_SESSIONS} ORDER BY updated_at DESC, created_at DESC, id`).all().map((r) => rowToSession(r, wsBySession.get(r.id)));
  }

  /**
   * Those of these sessions that are not here: the ones that are known to be deleted, and the ones that nothing is known of. One
   * whose messages are left is neither: a deletion takes them along, but the repair of a damaged database can lose a session alone.
   */
  missingSessions(sessionIds: readonly string[]): { readonly deleted: readonly string[]; readonly unknown: readonly string[] } {
    const missing = this.db.query<{ id: string; was_deleted: number }, [string]>(`
      SELECT value AS id, EXISTS (SELECT 1 FROM deleted_sessions WHERE id = value) AS was_deleted
      FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id = value)
        AND (was_deleted OR NOT EXISTS (SELECT 1 FROM messages WHERE session_id = value))
    `).all(JSON.stringify(sessionIds));
    const those = (wasDeleted: number): string[] => missing.flatMap(({ id, was_deleted }) => (was_deleted === wasDeleted ? [id] : []));
    return { deleted: those(1), unknown: those(0) };
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.query<RawSessionRow, [string]>(`${SELECT_SESSIONS} WHERE id = ?`).get(id);
    if (!row) return undefined;
    const roots = treeDurable.listSessionWorkspacesInDb(this.db, id);
    return rowToSession(row, roots.length > 0 ? roots : undefined);
  }

  /** Whether another session's reply started this one as an agent. */
  isAgentSession(sessionId: string): boolean {
    return this.db.query<{ is_agent: number | null }, [string]>('SELECT is_agent FROM sessions WHERE id = ?').get(sessionId)?.is_agent === 1;
  }

  /** The agents a session's replies started, and those these started in turn. */
  agentsOf(sessionId: string): string[] {
    return this.db.query<{ id: string }, [string]>(`
      WITH RECURSIVE agents(id) AS (
        SELECT id FROM sessions WHERE parent_session_id = ? AND is_agent = 1
        UNION SELECT s.id FROM agents JOIN sessions s ON s.parent_session_id = agents.id AND s.is_agent = 1
      ) SELECT id FROM agents
    `).all(sessionId).map(({ id }) => id);
  }

  /** The messages of all branches of a session, in the order they came. */
  messageIds(sessionId: string): string[] {
    this.flushStreamingDeltas([sessionId]);
    return this.db.query<{ id: string }, [string]>('SELECT id FROM messages WHERE session_id = ? ORDER BY created_at, rowid').all(sessionId).map(({ id }) => id);
  }

  listMessages(sessionId: string): MessageRecord[] {
    this.flushStreamingDeltas([sessionId]);
    return treeDurable.listMessagesTreeAwareInDb(this.db, sessionId);
  }

  /** The newest messages a session shows, oldest first, back to the first one that `isEnough`, or else all of them. */
  newestMessages(sessionId: string, isEnough: (message: MessageRecord) => boolean): MessageRecord[] {
    this.flushStreamingDeltas([sessionId]);
    const messages: MessageRecord[] = [];
    for (const message of treeDurable.newestMessagesInDb(this.db, sessionId)) {
      messages.push(message);
      if (isEnough(message)) break;
    }
    return messages.reverse();
  }

  /** The newest message a session shows, or the newest of those that `isIt`. */
  lastMessage(sessionId: string, isIt?: (message: treeDurable.MessageMarks) => boolean): MessageRecord | undefined {
    this.flushStreamingDeltas([sessionId]);
    const [message] = treeDurable.newestMessagesInDb(this.db, sessionId, isIt);
    return message;
  }

  /**
   * Whether nothing came after this reply. What was written into it, and it had not read when it was cut off, stands below it,
   * and so does what the assistant wrote by itself meanwhile.
   */
  endsWithReply({ sessionId, turnId, assistantMessageId }: Pick<CutOffTurn, 'sessionId' | 'turnId' | 'assistantMessageId'>): boolean {
    return this.lastMessage(sessionId, (message) => !message.isUnasked && (message.role !== 'user' || message.turnId !== turnId))?.id === assistantMessageId;
  }

  /** The user's newest messages in a session, oldest first, up to `maxChars` together. */
  recentUserMessages(sessionId: string, count: number, maxChars: number): string[] {
    const rows = this.db.query<{ content: string }, [string, number]>(
      "SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND own_turn_json IS NULL AND happened_json IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(sessionId, count);
    const kept: string[] = [];
    let left = maxChars;
    for (const { content } of rows) {
      const text = content.trim();
      if (!text) continue;
      if (left <= 0) break;
      kept.unshift(text.length > left ? `${firstChars(text, left)} …` : text);
      left -= text.length;
    }
    return kept;
  }

  callsOfTurn(sessionId: string, turnId: string): readonly ToolActivitySummary[] {
    return this.db.query<{ tools_json: string }, [string, string]>(
      "SELECT tools_json FROM messages WHERE session_id = ? AND turn_id = ? AND role = 'assistant' AND tools_json IS NOT NULL ORDER BY created_at, rowid",
    ).all(sessionId, turnId).flatMap((row) => JSON.parse(row.tools_json) as ToolActivitySummary[]);
  }

  /** The newest turn with a call of this id, which the program that made it gave. With `turnId` only that one, if it has such a call. */
  turnOfCall(sessionId: string, callId: string, turnId?: string): string | undefined {
    return this.db.query<{ turn_id: string }, [string, string, string | null]>(`
      SELECT turn_id FROM messages
      WHERE session_id = ?1 AND role = 'assistant' AND turn_id IS NOT NULL AND (?3 IS NULL OR turn_id = ?3) AND INSTR(tools_json, ?2) > 0
        AND EXISTS (SELECT 1 FROM json_each(tools_json) WHERE json_extract(value, '$.callId') = ?2)
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(sessionId, callId, turnId ?? null)?.turn_id;
  }

  /** The calls of a turn that still run. */
  runningCalls(sessionId: string, turnId: string): readonly ToolActivitySummary[] {
    return this.callsOfTurn(sessionId, turnId).filter(({ status }) => status === 'running');
  }

  /** What a turn said it used, and whether a later one of the session has said so too. */
  usageOfTurn(sessionId: string, turnId: string): { readonly usage: TurnUsage; readonly isOfEarlierTurn: boolean } | undefined {
    const [last] = this.usageRows(sessionId, 'turn_id = ?', turnId);
    if (!last) return undefined;
    const [later] = this.usageRows(sessionId, 'created_at > ? AND turn_id != ?', last.created_at, turnId);
    return { usage: JSON.parse(last.usage_json) as TurnUsage, isOfEarlierTurn: later !== undefined };
  }

  private usageRows(sessionId: string, which: string, ...values: (string | number)[]): { usage_json: string; created_at: number }[] {
    return this.db.query<{ usage_json: string; created_at: number }, (string | number)[]>(`
      SELECT usage_json, created_at FROM messages
      WHERE session_id = ? AND ${which} AND role = 'assistant' AND usage_json IS NOT NULL
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).all(sessionId, ...values);
  }

  /** What a turn's tool calls gave back, for those whose output was kept. */
  getToolOutputs(sessionId: string, turnId: string, callIds: readonly string[]): { readonly callId: string; readonly text: string }[] {
    const select = this.db.query<{ body: Uint8Array }, [string, string, string]>(
      'SELECT body FROM tool_outputs WHERE session_id = ? AND turn_id = ? AND call_id = ?',
    );
    return callIds.flatMap((callId) => {
      const row = select.get(sessionId, turnId, callId);
      return row ? [{ callId, text: Bun.zstdDecompressSync(new Uint8Array(row.body)).toString('utf8') }] : [];
    });
  }

  /** Keep the tool outputs a session came with from another machine. */
  addToolOutputs(sessionId: string, outputs: ReadonlyArray<{ readonly turnId: string; readonly callId: string; readonly text: string }>): void {
    this.db.transaction(() => {
      const insert = this.db.query('INSERT OR REPLACE INTO tool_outputs (session_id, turn_id, call_id, body) VALUES (?, ?, ?, ?)');
      for (const o of outputs) insert.run(sessionId, o.turnId, o.callId, Bun.zstdCompressSync(o.text));
    })();
  }

  /**
   * Writes messages of a session that is not there yet, and what the tools gave back (compressed with
   * zstd). They can be very many, so other work goes on in between, and they can come one part after the
   * other. Nobody is shown them before `importSessions` adds the session; when that does not happen,
   * `clearImport` takes them away. `claim` notes elsewhere that they are being stored, together with the
   * first of them.
   */
  async storeAhead(
    sessionId: string,
    messages: readonly MessageRecord[],
    toolOutputs: ReadonlyArray<{ readonly turnId: string; readonly callId: string; readonly body: Uint8Array }>,
    claim: () => void = () => {},
  ): Promise<void> {
    const insertOutput = this.db.query('INSERT OR REPLACE INTO tool_outputs (session_id, turn_id, call_id, body) VALUES (?, ?, ?, ?)');
    const storeMessage = (message: MessageRecord): void => this.applyProjection({ type: 'message.upserted', message }, message.updatedAt);
    await this.stepwise.run((function* () {
      claim();
      for (const message of messages) yield storeMessage(message);
      for (const { turnId, callId, body } of toolOutputs) yield void insertOutput.run(sessionId, turnId, callId, body);
    })());
  }

  /** A text between the messages of a session that clients are not told of yet. */
  storeNote(note: SessionNote): void {
    this.applyProjection({ type: 'session.noted', note }, note.createdAt);
  }

  /**
   * Adds sessions whose messages are stored already, all of them or none. Clients are told of the sessions;
   * the messages they read when one is opened. `alongside` writes what belongs to them elsewhere; when it
   * throws, there is no session.
   */
  importSessions(
    imported: {
      /** Given when the project of the sessions is new. */
      readonly project?: ProjectRecord | undefined;
      /**
       * Each after the one it belongs to. An agent is one that a reply of that session started. The numbers of its
       * checkpoints go on after `checkpointNumber`, the highest one it had where it comes from.
       */
      readonly sessions: ReadonlyArray<{
        readonly session: SessionRecord;
        readonly isAgent?: boolean | undefined;
        readonly checkpointNumber?: number | undefined;
      }>;
      /** What else clients are told of. */
      readonly events?: readonly CommitEntry[] | undefined;
    },
    alongside: () => void,
  ): void {
    if (this.closed) throw new Error('EventSink is closed');
    this.flushStreamingDeltas();
    const { project, sessions, events = [] } = imported;
    const setAgent = this.db.query('UPDATE sessions SET is_agent = 1 WHERE id = ?');
    // Those that came along are counted here.
    const setElsewhere = this.db.query(`
      UPDATE sessions SET checkpoints_elsewhere = MAX(0, ?2 - (SELECT COUNT(*) FROM checkpoints WHERE session_id = ?1)) WHERE id = ?1
    `);
    this.commitRaw(
      [
        ...(project ? [{ event: { type: 'project.upserted' as const, project } }] : []),
        // The reply that started an agent names it already, so only its record says what it is.
        ...sessions.map(({ session, isAgent }) => ({
          event: { type: 'session.created' as const, session: isAgent ? { ...session, agent: true as const } : session },
          sessionId: session.id,
        })),
        ...events,
      ],
      [],
      undefined,
      () => {
        for (const { session, isAgent, checkpointNumber } of sessions) {
          if (isAgent) setAgent.run(session.id);
          if (checkpointNumber) setElsewhere.run(session.id, checkpointNumber);
        }
        alongside();
      },
    );
  }

  /** One write of a very long text into a table of another package. */
  writeLarge(write: () => void): void {
    this.stepwise.runLarge(write);
  }

  /** Many writes into a table of another package. `writes` does one small piece each time it is asked. */
  writeInSteps(writes: Iterator<void>): Promise<void> {
    return this.stepwise.run(writes);
  }

  /** Takes away what was stored ahead for a session that was never added. */
  async clearImport(sessionId: string): Promise<void> {
    await this.stepwise.run(deleteUnlessAdded(this.db, sessionId));
  }

  /** Direct message lookup by ID across all branches (never filtered by `active_leaf_id`). */
  getMessage(messageId: string): MessageRecord | undefined {
    const written = this.db.query<{ session_id: string }, [string]>(
      "SELECT session_id FROM messages WHERE id = ? AND delivery_state = 'streaming'",
    ).get(messageId);
    if (written) this.flushStreamingDeltas([written.session_id]);
    const row = this.db.query<treeDurable.RawMessageRowWithTree, [string]>(
      'SELECT * FROM messages WHERE id = ?',
    ).get(messageId);
    return row && !isAside(row.session_id) ? treeDurable.rowToMessageWithTree(row) : undefined;
  }

  /** What there is to know of a message without its text and its files, which can be many megabytes. */
  aboutMessage(messageId: string): Pick<MessageRecord, 'sessionId' | 'parentId' | 'ownTurn' | 'happened'> | undefined {
    const row = this.db.query<{ session_id: string; parent_id: string | null; own_turn_json: string | null; happened_json: string | null }, [string]>(
      'SELECT session_id, parent_id, own_turn_json, happened_json FROM messages WHERE id = ?',
    ).get(messageId);
    if (!row || isAside(row.session_id)) return undefined;
    return {
      sessionId: row.session_id,
      ...(row.parent_id ? { parentId: row.parent_id } : {}),
      ...(row.own_turn_json ? { ownTurn: JSON.parse(row.own_turn_json) as MessageRecord['ownTurn'] } : {}),
      ...(row.happened_json ? { happened: JSON.parse(row.happened_json) as MessageRecord['happened'] } : {}),
    };
  }

  /** A reply as far as it is written, also what is not stored yet. Unlike `getMessage` it stores nothing, so a piece on its way can ask for what came before it. */
  replySoFar(messageId: string): MessageRecord | undefined {
    const row = this.db.query<treeDurable.RawMessageRowWithTree, [string]>('SELECT * FROM messages WHERE id = ?').get(messageId);
    if (!row) return undefined;
    const reply = treeDurable.rowToMessageWithTree(row);
    let { content, thinking = '' } = reply;
    let parts: readonly MessagePart[] | undefined = reply.parts;
    for (const { kind, delta, at } of this.deltaCoalescer.waiting(messageId)) {
      if (kind === 'turn.delta') {
        parts &&= addTextPart(parts, content.length, delta, at);
        content += delta;
      } else {
        parts &&= addThinkingPart(parts, thinking.length, delta, at);
        thinking += delta;
      }
    }
    return { ...reply, content, ...(thinking ? { thinking } : {}), ...(parts ? { parts: [...parts] } : {}) };
  }

  /** The newest file with this ID, or else this name, in a session or in one that has it as its agent. */
  findAttachment(sessionId: string, idOrName: string): AttachmentRecord | undefined {
    let at: string | undefined = sessionId;
    for (let depth = 0; at !== undefined && depth < 16; depth += 1) {
      const rows = this.db.query<{ attachments_json: string }, [string, string]>(
        'SELECT attachments_json FROM messages WHERE session_id = ? AND instr(attachments_json, ?) > 0 ORDER BY created_at DESC, rowid DESC',
      ).all(at, JSON.stringify(idOrName));
      for (const row of rows) {
        const files = JSON.parse(row.attachments_json) as AttachmentRecord[];
        const found = files.find(({ id }) => id === idOrName) ?? files.find(({ name }) => name === idOrName);
        if (found?.dataBase64 !== undefined || found?.storedAs !== undefined) return found;
      }
      at = this.getSession(at)?.parentSessionId;
    }
    return undefined;
  }

  /**
   * A message as the newest of the conversation shown, which can be one of several branches. Messages stand in the order of their
   * times, so it is never older than the one above it, also when the clock was set back.
   */
  asNewestMessage(message: MessageRecord): CommitEntry[] {
    const session = this.getSession(message.sessionId);
    const parentId = newestMessageId(this.db, message.sessionId);
    const parent = parentId ? this.getMessage(parentId) : undefined;
    const branchId = parent ? parent.branchId : session?.activeLeafId === treeDurable.BEFORE_FIRST_MESSAGE ? randomUUID() : undefined;
    const createdAt = Math.max(message.createdAt, parent?.createdAt ?? 0);
    return [
      {
        event: {
          type: 'message.upserted',
          message: {
            ...message, ...(parentId ? { parentId } : {}), ...(branchId ? { branchId } : {}), createdAt, updatedAt: Math.max(message.updatedAt, createdAt),
          },
        },
        sessionId: message.sessionId,
      },
      ...(session?.activeLeafId
        ? [{ event: { type: 'session.updated' as const, session: { ...session, activeLeafId: message.id } }, sessionId: session.id }]
        : []),
    ];
  }

  /**
   * Puts messages that were written elsewhere behind one of the conversation shown, before what was written here since. One
   * that is there already is only brought up to date. The outputs are compressed with zstd. False when the conversation shown
   * does not have the message `afterId`.
   */
  addMessagesBehind(
    sessionId: string,
    afterId: string,
    added: readonly MessageRecord[],
    toolOutputs: ReadonlyArray<{ readonly turnId: string; readonly callId: string; readonly body: Uint8Array }>,
  ): boolean {
    const session = this.getSession(sessionId);
    const shown = this.listMessages(sessionId);
    const at = shown.findIndex(({ id }) => id === afterId);
    if (!session || at < 0) return false;
    const there = new Map(shown.map((message) => [message.id, message]));
    const next = shown.slice(at + 1).find(({ id }) => !added.some((message) => message.id === id));
    let last = shown[at]!;
    const entries = added.map((message): CommitEntry => {
      const { parentId, branchId, createdAt } = there.get(message.id) ?? {
        parentId: last.id,
        branchId: last.branchId,
        createdAt: Math.max(last.createdAt, Math.min(message.createdAt, next ? next.createdAt - 1 : Infinity)),
      };
      last = {
        ...message, isFromElsewhere: true, ...(parentId ? { parentId } : {}), ...(branchId ? { branchId } : {}),
        createdAt, updatedAt: Math.max(createdAt, message.updatedAt),
      };
      return { event: { type: 'message.upserted', message: last }, sessionId };
    });
    if (last.id !== afterId && session.activeLeafId === afterId) {
      entries.push({ event: { type: 'session.updated', session: { ...session, activeLeafId: last.id } }, sessionId });
    }
    this.commit(entries, [], () => {
      const insert = this.db.query('INSERT OR REPLACE INTO tool_outputs (session_id, turn_id, call_id, body) VALUES (?, ?, ?, ?)');
      for (const { turnId, callId, body } of toolOutputs) insert.run(sessionId, turnId, callId, body);
      if (next) this.db.query('UPDATE messages SET parent_id = ? WHERE id = ? AND parent_id = ?').run(last.id, next.id, afterId);
    });
    return true;
  }

  /**
   * The reply that is being written has taken in what was sent since it began, so what it says from now on stands below that,
   * in a message of its own. One that has said nothing yet goes there itself. Gives the message it goes on in, and nothing when
   * it stands at the end already.
   */
  goOnBelow(sessionId: string, turnId: string): MessageRecord | undefined {
    this.flushStreamingDeltas([sessionId]);
    const reply = this.replyOfTurn(sessionId, turnId);
    const parentId = newestMessageId(this.db, sessionId);
    const parent = parentId === undefined ? undefined : this.getMessage(parentId);
    if (reply?.deliveryState !== 'streaming' || !parent || parent.id === reply.id) return undefined;
    // The conversation shown can be another one than that of the reply.
    let above: MessageRecord | undefined = parent;
    while (above && above.id !== reply.id) above = above.parentId === undefined ? undefined : this.getMessage(above.parentId);
    if (!above) return undefined;
    const now = Math.max(Date.now(), parent.createdAt + 1);
    if (isStillEmpty(reply)) {
      this.commit([{ event: { type: 'message.moved', sessionId, messageId: reply.id, parentId: parent.id, at: now }, sessionId }]);
      return { ...reply, parentId: parent.id, createdAt: now, updatedAt: now };
    }
    return this.goOnInNext(reply, turnId, upToMessage(reply, now), now);
  }

  /**
   * The model gave no answer to what stands at the end of the running reply, but calls of it go on. The reason stands there, and
   * the reply goes on in a message of its own below. Gives that one, and nothing when the reply has said nothing since the last
   * time this happened: then it goes on where it is, and the newest reason stands above it.
   */
  goOnAfterFailure(sessionId: string, turnId: string, error: string): MessageRecord | undefined {
    this.flushStreamingDeltas([sessionId]);
    const reply = this.replyOfTurn(sessionId, turnId);
    if (reply?.deliveryState !== 'streaming') return undefined;
    const above = isStillEmpty(reply) && reply.parentId !== undefined ? this.getMessage(reply.parentId) : undefined;
    if (above?.turnId === turnId && above.deliveryState === 'failed') {
      const { parts } = above;
      const message: MessageRecord = { ...above, ...failedReply(writtenOf(above), error), ...(parts ? { parts } : {}), updatedAt: Date.now() };
      this.commit([{ event: { type: 'message.upserted', message }, sessionId }]);
      return undefined;
    }
    const newest = newestMessageId(this.db, sessionId);
    const now = Math.max(Date.now(), reply.createdAt + 1, ((newest === undefined ? undefined : this.getMessage(newest))?.createdAt ?? 0) + 1);
    return this.goOnInNext(reply, turnId, upToFailure(reply, error, now), now);
  }

  /**
   * A reply that fails right below a request that had got no answer either, with nothing said in between, ends there: the reason
   * stands once. Gives the message it ends in and what takes the empty one away, and nothing for any other reply.
   */
  endsAtFailureAbove(sessionId: string, messageId: string): { readonly messageId: string; readonly entries: readonly CommitEntry[] } | undefined {
    const reply = this.getMessage(messageId);
    if (reply?.parentId === undefined || !isStillEmpty(reply)) return undefined;
    const above = this.getMessage(reply.parentId);
    if (above?.turnId !== reply.turnId || above?.deliveryState !== 'failed' || newestMessageId(this.db, sessionId) !== messageId) return undefined;
    if (this.db.query('SELECT 1 FROM session_notes WHERE session_id = ? AND after_message_id = ?').get(sessionId, messageId)) return undefined;
    const { event } = this.rewindEntry(sessionId, above.id);
    if (event.type !== 'session.rewound' || event.removedCount !== 1) return undefined;
    const { usage = above.usage } = reply;
    const message: MessageRecord = { ...above, ...(usage ? { usage } : {}), content: writtenOf(above), deliveryState: 'streaming', updatedAt: Date.now() };
    return {
      messageId: above.id,
      entries: [{ event: { ...event, isOfReply: true }, sessionId }, { event: { type: 'message.upserted', message }, sessionId }],
    };
  }

  /** The reply is over in this message, as `ended`, and goes on in one below the newest. */
  private goOnInNext(reply: MessageRecord, turnId: string, ended: MessageRecord, now: number): MessageRecord {
    const { sessionId, driverId, model } = reply;
    const next: MessageRecord = {
      id: randomUUID(), sessionId, turnId, role: 'assistant', content: '', ...(driverId ? { driverId } : {}), ...(model ? { model } : {}),
      deliveryState: 'streaming', tools: [], parts: [], createdAt: now, updatedAt: now,
    };
    this.commit([{ event: { type: 'message.upserted', message: ended }, sessionId }, ...this.asNewestMessage(next)], [], () => {
      this.db.query(`
        UPDATE outbox SET payload_json = json_set(payload_json, '$.assistantMessageId', ?)
        WHERE kind = 'run_turn' AND session_id = ? AND status IN ('pending', 'running') AND json_extract(payload_json, '$.turnId') = ?
      `).run(next.id, sessionId, turnId);
    });
    this.deltaCoalescer.clearTurn(sessionId, turnId, reply.id);
    return next;
  }

  /** The newest message of the conversation that a session shows. */
  newestMessageId(sessionId: string): string | undefined {
    return newestMessageId(this.db, sessionId);
  }

  /** List all active streaming messages in a session across all branches. */
  listStreamingMessages(sessionId: string): MessageRecord[] {
    this.flushStreamingDeltas([sessionId]);
    return this.db.query<treeDurable.RawMessageRowWithTree, [string]>(
      "SELECT * FROM messages WHERE session_id = ? AND delivery_state = 'streaming' ORDER BY created_at ASC, rowid ASC",
    ).all(sessionId).map(treeDurable.rowToMessageWithTree);
  }

  getQueuedAttachments(itemId: string): AttachmentRecord[] | undefined {
    const row = this.db.query<{ attachments_json: string | null }, [string]>(
      'SELECT attachments_json FROM queued_messages WHERE id = ?',
    ).get(itemId);
    if (!row?.attachments_json) return undefined;
    try {
      const parsed = JSON.parse(row.attachments_json) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as AttachmentRecord[];
      }
    } catch {
      // ignore malformed attachments JSON
    }
    return undefined;
  }

  /** What a queued message was written with; nothing for one from before that was kept. */
  getQueuedChoice(itemId: string): QueuedMessageRecord['writtenWith'] {
    const row = this.db.query<{ written_with_json: string | null }, [string]>(
      'SELECT written_with_json FROM queued_messages WHERE id = ?',
    ).get(itemId);
    return row?.written_with_json ? JSON.parse(row.written_with_json) as QueuedMessageRecord['writtenWith'] : undefined;
  }

  /** Where the next message of a session's queue stands. */
  endOfQueue(sessionId: string): number {
    return this.db.query<{ end: number }, [string]>('SELECT COALESCE(MAX(position) + 1, 0) AS "end" FROM queued_messages WHERE session_id = ?').get(sessionId)!.end;
  }

  listQueued(sessionId: string): QueuedMessageWithAttachments[] {
    return this.db.query<
      {
        id: string; session_id: string; content: string; attachments_json: string | null; own_turn_json: string | null; happened_json: string | null;
        begins_branch_json: string | null; position: number; created_at: number;
      },
      [string]
    >('SELECT id, session_id, content, attachments_json, own_turn_json, happened_json, begins_branch_json, position, created_at FROM queued_messages WHERE session_id = ? ORDER BY position ASC, created_at ASC')
      .all(sessionId)
      .map((r) => {
        let attachments: AttachmentRecord[] | undefined;
        if (r.attachments_json) {
          try {
            const parsed = JSON.parse(r.attachments_json) as unknown;
            if (Array.isArray(parsed) && parsed.length > 0) {
              attachments = parsed as AttachmentRecord[];
            }
          } catch {
            // ignore malformed JSON
          }
        }
        return {
          id: r.id,
          sessionId: r.session_id,
          content: r.content,
          ...(attachments ? { attachments } : {}),
          ...(r.own_turn_json ? { ownTurn: JSON.parse(r.own_turn_json) as QueuedMessageRecord['ownTurn'] } : {}),
          ...(r.happened_json ? { happened: JSON.parse(r.happened_json) as QueuedMessageRecord['happened'] } : {}),
          ...(r.begins_branch_json ? { beginsBranch: JSON.parse(r.begins_branch_json) as QueuedMessageRecord['beginsBranch'] } : {}),
          position: r.position,
          createdAt: r.created_at,
        };
      });
  }

  /** The secrets agents wait for right now. */
  listSecretPrompts(): OneUseSecretPromptRecord[] {
    return [...this.openSecretPrompts.values()];
  }

  /** What waits for the user on their other machines, as it is shown here. It is in none of the lists of what is asked on this one. */
  listAskedElsewhere(): AskedElsewhere {
    return this.askedElsewhere;
  }

  listApprovals(pendingOnly = true): ApprovalRecord[] {
    const sql = pendingOnly
      ? 'SELECT * FROM approvals WHERE status = \'pending\' ORDER BY created_at, rowid'
      : 'SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100';
    return this.db.query<
      {
        id: string; session_id: string; turn_id: string; call_id: string; tool_name: string;
        risk_class: string; summary: string; detail: string | null; status: string;
        decision_reason: string | null; created_at: number; resolved_at: number | null; extra_json: string | null;
      },
      []
    >(sql).all().map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      turnId: r.turn_id,
      callId: r.call_id,
      toolName: r.tool_name,
      riskClass: r.risk_class as ApprovalRecord['riskClass'],
      summary: r.summary,
      ...(r.detail ? { detail: r.detail } : {}),
      ...readApprovalExtra(r.extra_json),
      status: r.status as ApprovalRecord['status'],
      ...(r.decision_reason ? { decisionReason: r.decision_reason } : {}),
      createdAt: r.created_at,
      ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {}),
    }));
  }

  /** Those that can be gone back to, the newest first. */
  listCheckpoints(sessionId: string): CheckpointRecord[] {
    return this.db.query<treeDurable.RawCheckpointRowWithGroup, [string]>(treeDurable.CHECKPOINTS_OF_CHAT_SQL)
      .all(sessionId).map(treeDurable.rowToCheckpointWithGroup);
  }

  /** Also those that are gone, with why. */
  listAllCheckpoints(sessionId: string): Array<{ readonly checkpoint: CheckpointRecord; readonly gone: 'cleared' | 'broken' | undefined }> {
    return this.db.query<treeDurable.RawCheckpointRowWithGroup, [string]>('SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC, rowid DESC')
      .all(sessionId).map((row) => ({ checkpoint: treeDurable.rowToCheckpointWithGroup(row), gone: row.gone ?? undefined }));
  }

  /** Those with these names in Git, of all chats, the newest first. */
  checkpointsNamed(refNames: readonly string[]): readonly { readonly refName: string; readonly createdAt: number }[] {
    return this.db.query<{ readonly refName: string; readonly createdAt: number }, [string]>(`
      SELECT ref_name AS refName, created_at AS createdAt FROM checkpoints
      WHERE ref_name IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, rowid DESC
    `).all(JSON.stringify(refNames));
  }

  /** The number that the next checkpoint of a chat gets in its name. */
  nextCheckpointNumber(sessionId: string): number {
    const made = this.db.query<{ readonly count: number }, [string]>(`
      SELECT COUNT(*) + COALESCE((SELECT checkpoints_elsewhere FROM sessions WHERE id = ?1), 0) AS count FROM checkpoints WHERE session_id = ?1
    `).get(sessionId);
    return (made?.count ?? 0) + 1;
  }

  /** Notes which checkpoints Git has and which it has cleared away, by their ids. When the list is another one by that, the apps are told. */
  noteCheckpoints(sessionId: string, isInGit: ReadonlyMap<string, boolean>): void {
    const all = this.listAllCheckpoints(sessionId).map(({ checkpoint, gone }) => (
      { checkpoint, gone, isThere: gone !== 'broken' && (isInGit.get(checkpoint.id) ?? gone === undefined) }));
    if (all.every(({ isThere, gone }) => isThere === (gone === undefined))) return;
    const checkpoints = all.flatMap(({ checkpoint, isThere }) => (isThere ? [checkpoint] : []));
    this.commit([{ sessionId, event: { type: 'checkpoints.updated', sessionId, checkpoints } }]);
  }

  /** Notes that these checkpoints can never be gone back to again, by their names in Git. */
  noteBrokenCheckpoints(refNames: readonly string[]): void {
    const chats = this.db.query<{ readonly id: string }, [string]>(
      "UPDATE checkpoints SET gone = 'broken' WHERE ref_name IN (SELECT value FROM json_each(?)) RETURNING session_id AS id",
    ).all(JSON.stringify(refNames));
    for (const sessionId of new Set(chats.map(({ id }) => id))) {
      this.commit([{ sessionId, event: { type: 'checkpoints.updated', sessionId, checkpoints: this.listCheckpoints(sessionId) } }]);
    }
  }

  recordCheckpoint(checkpoint: CheckpointRecord): EventEnvelope {
    return this.commit([{ sessionId: checkpoint.sessionId, event: { type: 'checkpoint.created', checkpoint } }])[0]!;
  }

  listCheckpointsByGroup(sessionId: string, groupId: string): CheckpointRecord[] { return treeDurable.listCheckpointsByGroupInDb(this.db, sessionId, groupId); }
  attachSessionWorkspace(sessionId: string, root: Omit<SessionWorkspaceRoot, 'attachedAt'> & { readonly attachedAt?: number | undefined }): SessionWorkspaceRoot { return treeDurable.attachSessionWorkspaceInDb(this.db, sessionId, root); }
  detachSessionWorkspace(sessionId: string, path: string): boolean { return treeDurable.detachSessionWorkspaceInDb(this.db, sessionId, path); }
  listSessionWorkspaces(sessionId: string): SessionWorkspaceRoot[] { return treeDurable.listSessionWorkspacesInDb(this.db, sessionId); }
  deleteSession(sessionId: string): void {
    this.flushStreamingDeltas();
    this.purgeSessionDeltaTracking(sessionId);
    this.commitAtomic(() => ({ events: [{ sessionId, event: { type: 'session.deleted', sessionId } }] }));
  }

  suspendTurn(input: treeDurable.SuspendTurnInput): TurnSuspensionRecord { return treeDurable.suspendTurnWithBridge(this.treeDurableBridge, input); }
  cancelActiveSuspensions(sessionId: string): number {
    let cancelled = 0;
    this.commitAtomic(() => {
      const now = Date.now();
      cancelled = treeDurable.cancelActiveSuspensionsInDb(this.db, sessionId, now);
      const sess = this.getSession(sessionId);
      if (!sess || sess.status !== 'suspended') return null;
      const fleetEv = treeDurable.buildFleetTransitionEventInDb(this.db, sessionId, ['running', 'waiting'], 'idle', now);
      return {
        events: [
          { sessionId, event: { type: 'session.updated', session: { ...sess, status: 'idle', activeTurnId: null, updatedAt: now } } },
          ...(fleetEv ? [fleetEv] : []),
        ],
      };
    });
    return cancelled;
  }
  getActiveSuspension(sessionId: string): TurnSuspensionRecord | undefined { return treeDurable.getActiveSuspensionInDb(this.db, sessionId); }
  listDueSuspensions(now = Date.now()): TurnSuspensionRecord[] { return treeDurable.listDueSuspensionsInDb(this.db, now); }
  resumeSuspension(suspensionId: string, opts?: { readonly resumedAt?: number | undefined; readonly resumedBy?: 'timer' | 'signal' | 'manual' | undefined; readonly signalName?: string | undefined }): TurnSuspensionRecord | undefined { return treeDurable.resumeSuspensionWithBridge(this.treeDurableBridge, suspensionId, opts); }
  recordTurnSignal(input: treeDurable.RecordTurnSignalInput): { readonly signal: TurnSignalRecord; readonly deduplicated: boolean } { return treeDurable.recordTurnSignalWithBridge(this.treeDurableBridge, input); }
  markTurnSignalDelivered(signalId: string, deliveredAt?: number): boolean { return treeDurable.markTurnSignalDeliveredInDb(this.db, signalId, deliveredAt); }
  createCodemodeRun(input: treeDurable.CreateCodemodeRunInput): CodemodeRunRecord { return treeDurable.createCodemodeRunInDb(this.db, input); }
  getCodemodeRun(runId: string): CodemodeRunRecord | undefined { return treeDurable.getCodemodeRunInDb(this.db, runId); }
  appendCodemodeJournalEntry(input: treeDurable.AppendCodemodeJournalEntryInput): CodemodeJournalEntry { return treeDurable.appendCodemodeJournalEntryInDb(this.db, input); }
  listCodemodeJournalEntries(runId: string): CodemodeJournalEntry[] { return treeDurable.listCodemodeJournalEntriesInDb(this.db, runId); }
  completeCodemodeRun(runId: string, status?: Exclude<CodemodeRunStatus, 'running'>, completedAt?: number, sessionId?: string): CodemodeRunRecord | undefined { return treeDurable.completeCodemodeRunInDb(this.db, runId, status, completedAt, sessionId); }
  deleteCodemodeRun(runId: string, sessionId: string): void { treeDurable.deleteCodemodeRunInDb(this.db, runId, sessionId); }
  resumeCodemodeRun(runId: string, sessionId: string): void { treeDurable.resumeCodemodeRunInDb(this.db, runId, sessionId); }
  cutOffCodemodeRuns(sessionId: string, from: number, to: number): readonly treeDurable.CutOffCodemodeRun[] { return treeDurable.cutOffCodemodeRunsInDb(this.db, sessionId, from, to); }
  takeCutOffCodemodeRuns(sessionId: string, since: number): readonly treeDurable.CutOffCodemodeRun[] { return treeDurable.takeCutOffCodemodeRunsInDb(this.db, sessionId, since); }
  getSessionTree(sessionId: string, previewChars?: number): treeDurable.SessionMessageTree { this.flushStreamingDeltas([sessionId]); return treeDurable.getSessionTreeInDb(this.db, sessionId, previewChars); }
  switchSessionBranch(sessionId: string, targetLeafId: string): treeDurable.SwitchSessionBranchResult { return treeDurable.switchSessionBranchWithBridge(this.treeDurableBridge, sessionId, targetLeafId); }
  saveBranchSummary(input: treeDurable.SaveBranchSummaryInput): BranchSummaryRecord { return treeDurable.saveBranchSummaryInDb(this.db, input); }
  listBranchSummaries(sessionId: string): BranchSummaryRecord[] { return treeDurable.listBranchSummariesInDb(this.db, sessionId); }
  upsertAcpAgent(agent: Omit<AcpAgentRecord, 'updatedAt'> & { readonly updatedAt?: number | undefined }): AcpAgentRecord { return treeDurable.upsertAcpAgentInDb(this.db, agent); }
  listAcpAgents(enabledOnly = false): AcpAgentRecord[] { return treeDurable.listAcpAgentsInDb(this.db, enabledOnly); }
  removeAcpAgent(id: string): boolean { return treeDurable.removeAcpAgentInDb(this.db, id); }

  listFleetNodes(): FleetNodeRecord[] {
    return this.db.query<
      {
        id: string; parent_id: string | null; session_id: string | null; kind: string;
        driver_id: string | null; label: string; status: string; is_background_service: number;
        host_node_id?: string | null; remote_session_id?: string | null; fencing_token?: number | null;
        updated_at: number;
      },
      []
    >('SELECT * FROM fleet_nodes ORDER BY updated_at DESC').all().map((r) => ({
      id: r.id,
      ...(r.parent_id ? { parentId: r.parent_id } : {}),
      ...(r.session_id ? { sessionId: r.session_id } : {}),
      kind: r.kind as FleetNodeRecord['kind'],
      ...(r.driver_id ? { driverId: r.driver_id as DriverId } : {}),
      label: r.label,
      status: r.status as FleetNodeRecord['status'],
      isBackgroundService: r.is_background_service === 1,
      ...(r.host_node_id ? { hostNodeId: r.host_node_id } : {}),
      ...(r.remote_session_id ? { remoteSessionId: r.remote_session_id } : {}),
      ...(r.fencing_token !== null && r.fencing_token !== undefined ? { fencingToken: r.fencing_token } : {}),
      updatedAt: r.updated_at,
    }));
  }

  getAutonomyLevel(): AutonomyLevel {
    const permissionMode = this.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const storedAutonomy = this.getSetting<string | null>('autonomy.level', null);
    return storedAutonomy && (AUTONOMY_LEVELS as readonly string[]).includes(storedAutonomy)
      ? (storedAutonomy as AutonomyLevel)
      : permissionModeToAutonomyLevel(permissionMode);
  }

  /** How much models that can think do so, unless their program or chat has a level of its own. Missing while none was chosen. */
  getReasoningEffort(): ReasoningEffort | undefined {
    return ReasoningEffortSchema.safeParse(this.getSetting<unknown>('model.reasoningEffort', undefined)).data;
  }

  getShellSnapshot(): ShellSnapshot {
    this.flushStreamingDeltas([]);
    const permissionMode = this.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const autonomyLevel = this.getAutonomyLevel();
    return {
      cursor: this.getCurrentSeq(),
      now: Date.now(),
      serviceId: this.serviceId,
      computerName: this.computerName(),
      permissionMode,
      autonomyLevel,
      reasoningEffort: this.getReasoningEffort(),
      defaultDriver: this.getSetting<DriverId>('drivers.default', 'native'),
      providerDrivers: this.getSetting<Record<string, DriverId>>('drivers.providers', {}),
      drivers: this.driverStatuses,
      projects: this.allProjects(),
      sessions: this.listSessions(),
      approvals: [...this.listApprovals(true), ...this.askedElsewhere.approvals],
      secretPrompts: [...this.openSecretPrompts.values(), ...this.askedElsewhere.secretPrompts],
      failedModules: this.failedModules,
      modulesOff: this.modulesOff,
      copiedHome: this.copiedHome,
      endsAfter: this.endsAfter,
      fleet: [...agentRows(this.listFleetNodes())],
      previews: this.previewTargets,
    };
  }

  /** A session with its messages, or with one part of them. A part before a message comes without queue and checkpoints. */
  getSessionDetail(sessionId: string, part?: treeDurable.SessionPart): SessionDetailSnapshot | undefined {
    this.flushStreamingDeltas([sessionId]);
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    const isOlderPart = part?.before !== undefined;
    return withTranscript(this.db, {
      cursor: this.getCurrentSeq(),
      session,
      ...treeDurable.readMessagesInDb(this.db, sessionId, part),
      queued: isOlderPart ? [] : this.listQueued(sessionId),
      checkpoints: isOlderPart ? [] : this.listCheckpoints(sessionId),
    }, part);
  }

  /** The work of agents and workflow steps a session's replies started, by their session ids. */
  getAgentRuns(sessionId: string, agentIds: readonly string[]): AgentRunRecord[] {
    return readAgentRuns(this.db, sessionId, this.listMessages(sessionId), agentIds);
  }

  /** The work of one agent, and after it that of those it has started in turn. */
  getAgentRun(agentId: string): AgentRunRecord[] {
    this.flushStreamingDeltas([agentId]);
    return readAgentRun(this.db, agentId);
  }

  listNotes(sessionId: string): SessionNote[] {
    return listNotes(this.db, sessionId);
  }

  /** Keep text that was shown after the newest message. Nothing happens when its id is there already. */
  addNote(note: Omit<SessionNote, 'afterMessageId' | 'createdAt'>): SessionNote | undefined {
    const known = this.db.query<{ id: string }, [string, string]>('SELECT id FROM session_notes WHERE session_id = ? AND id = ?')
      .get(note.sessionId, note.id);
    if (known) return undefined;
    const afterMessageId = newestMessageId(this.db, note.sessionId);
    const kept: SessionNote = { ...note, ...(afterMessageId ? { afterMessageId } : {}), createdAt: Date.now() };
    this.commit([{ event: { type: 'session.noted', note: kept }, sessionId: note.sessionId }]);
    return kept;
  }

  /** Say after the newest message that the decision model fails, once there however often it does and answers again meanwhile. */
  addFailureNote(sessionId: string, text: string): void {
    const afterMessageId = newestMessageId(this.db, sessionId);
    const note: SessionNote = {
      sessionId, id: modelFailureNoteId(afterMessageId ?? ''), ...(afterMessageId ? { afterMessageId } : {}), tone: 'error', text, createdAt: Date.now(),
    };
    this.commit([{ event: { type: 'session.noted', note }, sessionId }]);
  }

  /** Have the notes about a failure of the decision model that is over say `text`, where they are. */
  changeFailureNotes(text: string): void {
    const changed = listFailureNotes(this.db);
    if (changed.length === 0) return;
    this.commit(changed.map((note) => ({ event: { type: 'session.noted', note: { ...note, tone: 'plain', text } }, sessionId: note.sessionId })));
  }

  /**
   * Off-main-thread WAL async search (falls back cleanly to sync on `:memory:` or non-WAL mounts).
   * Always flushes buffered streaming deltas BEFORE dispatching to the read worker.
   */
  async searchSessionsAndMessagesAsync(query: string, limit = 50): Promise<SearchSessionsAndMessagesResult> {
    if (this.closed) throw new Error('EventSink is closed');
    this.flushStreamingDeltas([]);
    if (!this.longWorker) {
      return this.searchSessionsAndMessages(query, limit);
    }
    try {
      const { result, ftsCorrupt } = await this.inTurn(this.longWorker, (worker) => worker.searchSessionsAndMessages(
        query,
        limit,
        this.fts5Enabled,
      ));
      if (ftsCorrupt) this.disableBrokenFts5Triggers();
      return result;
    } catch (err) {
      if (this.longWorker.isClosed()) throw err;
      return this.searchSessionsAndMessages(query, limit);
    }
  }

  /** The chats that a search finds, page by page, each with the number of its messages that hold the words. */
  searchChats(search: ChatSearch, signal?: AbortSignal): Promise<FoundChats> {
    return this.findApart(
      (worker) => worker.searchChats(search, this.fts5Enabled, signal),
      (all, words, onBroken) => findChats(all, search, words, onBroken),
      signal,
    );
  }

  /** The texts of all messages that hold the words of a search, piece by piece. */
  foundTexts(query: string, after: number, signal?: AbortSignal): Promise<FoundTexts> {
    return this.findApart(
      (worker) => worker.foundTexts(query, after, this.fts5Enabled, signal),
      (all, words, onBroken) => foundTexts(all, query, after, words, onBroken),
      signal,
    );
  }

  /** Hands over one long job after the other, so that the thread can end with a stopped search. */
  private inTurn<T>(worker: SqliteReadWorkerClient, job: (worker: SqliteReadWorkerClient) => Promise<T>): Promise<T> {
    const own = this.lastLongJob.then(() => job(worker));
    this.lastLongJob = own.catch(() => {});
    return own;
  }

  /** Searches in the thread for long jobs, or here when there is none. */
  private async findApart<T>(
    there: (worker: SqliteReadWorkerClient) => Promise<{ readonly result: T; readonly ftsCorrupt: boolean }>,
    here: (all: <Row>(sql: string, params: readonly SQLQueryBindings[]) => Row[], words: NextWord | undefined, onBroken: () => void) => T,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (this.closed) throw new Error('EventSink is closed');
    this.flushStreamingDeltas([]);
    const onBroken = (): void => this.disableBrokenFts5Triggers();
    if (this.longWorker) {
      try {
        const { result, ftsCorrupt } = await this.inTurn(this.longWorker, there);
        if (ftsCorrupt) onBroken();
        return result;
      } catch (err) {
        if (signal?.aborted || this.longWorker.isClosed()) throw err;
      }
    }
    const words = this.fts5Enabled ? wordsOf(this.db, 'messages_fts') : undefined;
    return here((sql, params) => this.db.query<never, SQLQueryBindings[]>(sql).all(...params), words, onBroken);
  }

  /** The rows of texts and numbers that a query of a module finds, read in the thread for those, or here when there is none. */
  async readApart<Row>(query: TableQuery, signal?: AbortSignal): Promise<Iterable<Row>> {
    if (this.closed) throw new Error('EventSink is closed');
    if (this.moduleWorker) {
      try {
        return await this.moduleWorker.rows<Row>(query, signal);
      } catch (err) {
        if (signal?.aborted || this.moduleWorker.isClosed()) throw err;
      }
    }
    return readHere<Row>(this.db, query);
  }

  /**
   * Off-main-thread WAL async cursor replay (falls back cleanly to sync on `:memory:` or non-WAL mounts).
   * Always flushes buffered streaming deltas BEFORE dispatching to the read worker.
   */
  async readEventsSinceAsync(sinceSeq: number, sessionId?: string, mostMissed?: number): Promise<ReadEventsSinceResult> {
    if (this.closed) throw new Error('EventSink is closed');
    this.flushStreamingDeltas();
    if (!this.readWorker) {
      return this.readEventsSince(sinceSeq, sessionId, mostMissed);
    }
    try {
      const page = await this.readWorker.readEventsSince(sinceSeq, sessionId, mostMissed);
      return { ...page, events: page.events.map((envelope) => this.longEvents.shared(envelope)) };
    } catch (err) {
      if (this.closed) throw err;
      return this.readEventsSince(sinceSeq, sessionId, mostMissed);
    }
  }

  /**
   * Off-main-thread WAL async shell snapshot (falls back cleanly to sync on `:memory:` or non-WAL mounts).
   * Always flushes buffered streaming deltas BEFORE dispatching to the read worker.
   */
  async getShellSnapshotAsync(): Promise<ShellSnapshot> {
    if (this.closed) throw new Error('EventSink is closed');
    this.flushStreamingDeltas([]);
    if (!this.readWorker) {
      return this.getShellSnapshot();
    }
    try {
      const data = await this.readWorker.getShellSnapshotData();
      return {
        ...data,
        now: Date.now(),
        serviceId: this.serviceId,
        computerName: this.computerName(),
        drivers: this.driverStatuses,
        previews: this.previewTargets,
        approvals: [...data.approvals, ...this.askedElsewhere.approvals],
        secretPrompts: [...this.openSecretPrompts.values(), ...this.askedElsewhere.secretPrompts],
        failedModules: this.failedModules,
        modulesOff: this.modulesOff,
        copiedHome: this.copiedHome,
        endsAfter: this.endsAfter,
      };
    } catch (err) {
      if (this.closed) throw err;
      return this.getShellSnapshot();
    }
  }

  upsertExternalProtocolRun(record: ExternalProtocolRunRecord): void {
    if (this.closed) return;
    this.db.query(`
      INSERT INTO external_protocol_runs (
        id, kind, session_id, principal_key, model, turn_id, status, output, error, next_json, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        session_id = excluded.session_id,
        principal_key = excluded.principal_key,
        model = excluded.model,
        turn_id = excluded.turn_id,
        status = excluded.status,
        output = excluded.output,
        error = excluded.error,
        next_json = excluded.next_json,
        updated_at = excluded.updated_at
    `).run(
      record.id,
      record.kind,
      record.sessionId,
      record.principalKey,
      record.model ?? null,
      record.turnId ?? null,
      record.status,
      record.output ?? null,
      record.error ?? null,
      record.next ? JSON.stringify(record.next) : null,
      record.createdAt,
      record.updatedAt,
    );
  }

  getExternalProtocolRun(id: string): ExternalProtocolRunRecord | null {
    if (this.closed) return null;
    const row = this.db.query<RawExternalProtocolRunRow, [string]>(
      'SELECT * FROM external_protocol_runs WHERE id = ?',
    ).get(id);
    return row ? rowToExternalProtocolRun(row) : null;
  }

  listExternalProtocolRuns(opts?: {
    readonly statuses?: readonly ExternalProtocolRunStatus[] | undefined;
    readonly limit?: number | undefined;
  }): ExternalProtocolRunRecord[] {
    if (this.closed) return [];
    // To SQLite, less than nothing means all.
    const limit = opts?.limit ?? -1;
    const statuses = opts?.statuses?.filter((s) => s.length > 0) ?? [];
    if (statuses.length === 0) {
      return this.db.query<RawExternalProtocolRunRow, [number]>(
        'SELECT * FROM external_protocol_runs ORDER BY updated_at DESC, id DESC LIMIT ?',
      ).all(limit).map(rowToExternalProtocolRun);
    }
    const placeholders = statuses.map(() => '?').join(', ');
    return this.db.query<RawExternalProtocolRunRow, (string | number)[]>(
      `SELECT * FROM external_protocol_runs WHERE status IN (${placeholders}) ORDER BY updated_at DESC, id DESC LIMIT ?`,
    ).all(...statuses, limit).map(rowToExternalProtocolRun);
  }

  /** Forgets the runs that ended before a time, and gives their number. */
  pruneExternalProtocolRuns({ endedBefore }: { readonly endedBefore: number }): number {
    if (this.closed) return 0;
    return this.db.query(
      "DELETE FROM external_protocol_runs WHERE status IN ('completed', 'failed', 'canceled') AND updated_at < ?",
    ).run(endedBefore).changes;
  }

  getWorkspaceTrust(rawPath: string): 'trusted' | 'untrusted' | 'unknown' {
    if (this.closed) return 'unknown';
    const target = normalizeWorkspaceTrustPath(rawPath);
    if (!target) return 'unknown';
    const rows = this.db.query<{ path: string; trusted: number }, []>(
      'SELECT path, trusted FROM trusted_workspaces',
    ).all();
    let bestMatchLen = -1;
    let bestTrusted: number | null = null;
    for (const row of rows) {
      const normalizedRowPath = normalizeWorkspaceTrustPath(row.path);
      if (!normalizedRowPath) continue;
      if (normalizedRowPath === target) {
        return row.trusted === 1 ? 'trusted' : 'untrusted';
      }
      if (isWorkspacePathEqualOrInside(normalizedRowPath, target) && normalizedRowPath.length > bestMatchLen) {
        bestMatchLen = normalizedRowPath.length;
        bestTrusted = row.trusted;
      }
    }
    if (bestTrusted === null) return 'unknown';
    return bestTrusted === 1 ? 'trusted' : 'untrusted';
  }

  isWorkspaceTrusted(rawPath: string): boolean {
    return this.getWorkspaceTrust(rawPath) === 'trusted';
  }

  setWorkspaceTrust(rawPath: string, trusted: boolean): { readonly path: string; readonly trusted: boolean; readonly decidedAt: number } {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    const canonical = normalizeWorkspaceTrustPath(rawPath);
    if (!canonical) {
      throw new Error('Workspace path cannot be empty');
    }
    const decidedAt = Date.now();
    const trustedInt = trusted ? 1 : 0;
    this.db.transaction(() => {
      // Collapse any grandfathered alias path (e.g. symlink or trailing slash) that resolves to the same canonical path
      const existingRows = this.db.query<{ path: string }, []>('SELECT path FROM trusted_workspaces').all();
      for (const row of existingRows) {
        if (row.path !== canonical && normalizeWorkspaceTrustPath(row.path) === canonical) {
          this.db.query('DELETE FROM trusted_workspaces WHERE path = ?').run(row.path);
        }
      }
      this.db.query(
        `INSERT INTO trusted_workspaces (path, trusted, decided_at)
         VALUES (?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           trusted = excluded.trusted,
           decided_at = excluded.decided_at`,
      ).run(canonical, trustedInt, decidedAt);
    })();
    return { path: canonical, trusted, decidedAt };
  }

  listTrustedWorkspaces(): Array<{ readonly path: string; readonly trusted: boolean; readonly decidedAt: number }> {
    if (this.closed) return [];
    const rows = this.db.query<{ path: string; trusted: number; decided_at: number }, []>(
      'SELECT path, trusted, decided_at FROM trusted_workspaces ORDER BY decided_at DESC, path ASC',
    ).all();
    return rows.map((r) => ({
      path: r.path,
      trusted: r.trusted === 1,
      decidedAt: r.decided_at,
    }));
  }

  /**
   * Off-main-thread WAL async session detail lookup (falls back cleanly to sync on `:memory:` or non-WAL mounts).
   * Always flushes buffered streaming deltas BEFORE dispatching to the read worker. With `signal` the reading ends.
   */
  async getSessionDetailAsync(sessionId: string, part?: treeDurable.SessionPart, signal?: AbortSignal): Promise<SessionDetailSnapshot | undefined> {
    if (this.closed) throw new Error('EventSink is closed');
    this.flushStreamingDeltas([sessionId]);
    if (!this.readWorker) {
      return this.getSessionDetail(sessionId, part);
    }
    try {
      return await this.readWorker.getSessionDetail(sessionId, part, signal);
    } catch (err) {
      if (this.closed || signal?.aborted) throw err;
      return this.getSessionDetail(sessionId, part);
    }
  }
}

export type ExternalProtocolRunKind = 'run' | 'a2a';

export type ExternalProtocolRunStatus =
  | 'queued'
  | 'running'
  | 'suspended'
  | 'completed'
  | 'failed'
  | 'canceled';

/** What a run does once its chat is free. */
export interface ExternalProtocolRunNext {
  /** It waits for a signal or a time, and sends its message after that. */
  readonly wait?: {
    readonly prompt: string;
    readonly signalName?: string | undefined;
    readonly wakeAt?: number | undefined;
  } | undefined;
  /** It goes on with these messages, which wait in the queue. */
  readonly messageIds?: readonly string[] | undefined;
}

export interface ExternalProtocolRunRecord {
  readonly id: string;
  readonly kind: ExternalProtocolRunKind;
  readonly sessionId: string;
  readonly principalKey: string;
  readonly model?: string | undefined;
  readonly turnId?: string | undefined;
  readonly status: ExternalProtocolRunStatus;
  readonly output?: string | undefined;
  readonly error?: string | undefined;
  readonly next?: ExternalProtocolRunNext | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface RawExternalProtocolRunRow {
  id: string;
  kind: string;
  session_id: string;
  principal_key: string;
  model: string | null;
  turn_id: string | null;
  status: string;
  output: string | null;
  error: string | null;
  next_json: string | null;
  created_at: number;
  updated_at: number;
}

function rowToExternalProtocolRun(row: RawExternalProtocolRunRow): ExternalProtocolRunRecord {
  const kind: ExternalProtocolRunKind = row.kind === 'a2a' ? 'a2a' : 'run';
  const status: ExternalProtocolRunStatus =
    row.status === 'queued'
    || row.status === 'running'
    || row.status === 'suspended'
    || row.status === 'completed'
    || row.status === 'failed'
    || row.status === 'canceled'
      ? row.status
      : 'failed';
  return {
    id: row.id,
    kind,
    sessionId: row.session_id,
    principalKey: row.principal_key,
    ...(row.model !== null ? { model: row.model } : {}),
    ...(row.turn_id !== null ? { turnId: row.turn_id } : {}),
    status,
    ...(row.output !== null ? { output: row.output } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.next_json !== null ? { next: JSON.parse(row.next_json) as ExternalProtocolRunNext } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface RawSessionRow {
  id: string;
  project_id: string;
  parent_session_id?: string | null;
  title: string;
  driver_id: string;
  model: string | null;
  options_json?: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  active_leaf_id?: string | null;
  origin_node_id?: string | null;
  lease_fencing_token?: number | null;
  status: string;
  active_turn_id: string | null;
  last_usage_json?: string | null;
  created_at: number;
  updated_at: number;
  pinned: number | null;
  archived: number | null;
  assistant: number | null;
  is_agent: number | null;
  overrides_json: string | null;
}

function rowToSession(
  r: RawSessionRow,
  workspaceRoots?: readonly SessionWorkspaceRoot[] | undefined,
): SessionRecord {
  let lastUsage: TurnUsage | undefined;
  if (r.last_usage_json) {
    try { lastUsage = JSON.parse(r.last_usage_json) as TurnUsage; } catch { /* ignore */ }
  }
  return {
    id: r.id,
    projectId: r.project_id,
    ...(r.parent_session_id ? { parentSessionId: r.parent_session_id } : {}),
    title: r.title,
    ...(r.assistant ? { assistant: true } : {}),
    ...(r.is_agent === 1 ? { agent: true } : {}),
    ...(r.pinned ? { pinned: true } : {}),
    ...(r.archived ? { archived: true } : {}),
    driverId: r.driver_id as DriverId,
    ...(r.model ? { model: r.model } : {}),
    ...(r.options_json ? { options: JSON.parse(r.options_json) as SessionRecord['options'] } : {}),
    ...ownLevelsOf(r.overrides_json),
    ...(r.worktree_path ? { worktreePath: r.worktree_path } : {}),
    ...(r.branch_name ? { branchName: r.branch_name } : {}),
    ...(workspaceRoots && workspaceRoots.length > 0 ? { workspaceRoots: [...workspaceRoots] } : {}),
    ...(r.active_leaf_id ? { activeLeafId: r.active_leaf_id } : {}),
    ...(r.origin_node_id ? { originNodeId: r.origin_node_id } : {}),
    ...(r.lease_fencing_token !== null && r.lease_fencing_token !== undefined ? { leaseFencingToken: r.lease_fencing_token } : {}),
    status: r.status as SessionRecord['status'],
    activeTurnId: r.active_turn_id,
    ...(lastUsage ? { lastUsage } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function inferSessionId(event: SessionEvent): string | undefined {
  if ('sessionId' in event && typeof event.sessionId === 'string') return event.sessionId;
  if (event.type === 'session.created' || event.type === 'session.updated') return event.session.id;
  if (event.type === 'message.upserted') return event.message.sessionId;
  if (event.type === 'queue.enqueued') return event.item.sessionId;
  if (event.type === 'approval.requested' || event.type === 'approval.resolved') return event.approval.sessionId;
  if (event.type === 'checkpoint.created') return event.checkpoint.sessionId;
  if (event.type === 'fleet.upserted') return event.node.sessionId;
  if (event.type === 'secret_prompt.requested') return event.prompt.sessionId;
  return undefined;
}

function inferOutboxSessionId(payload: Record<string, unknown>): string | undefined {
  const raw = payload['sessionId'];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function normalizeReplayClass(raw: string | null | undefined): OutboxReplayClass {
  return raw === 'replay_safe' ? 'replay_safe' : 'process_bound';
}

function normalizeWorkspaceTrustPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) return '';
  const resolved = resolve(trimmed);
  let canonical = resolved;
  try {
    canonical = realPath(resolved);
  } catch {
    // Walk up until an existing ancestor resolves through symlinks (e.g. macOS `/var` -> `/private/var`)
    // so non-existent subdirectories under a symlinked parent match their canonical trusted root.
    const tail: string[] = [];
    let cursor = resolved;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) {
        canonical = resolved;
        break;
      }
      tail.unshift(basename(cursor));
      cursor = parent;
      try {
        const realAncestor = realPath(cursor);
        canonical = join(realAncestor, ...tail);
        break;
      } catch {
        // Keep walking up
      }
    }
  }
  return canonical.length > 1 ? canonical.replace(/[\\/]+$/, '') : canonical;
}

function isWorkspacePathEqualOrInside(ancestor: string, target: string): boolean {
  if (ancestor === target) return true;
  const rel = relative(ancestor, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
