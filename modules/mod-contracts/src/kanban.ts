import type { Database } from 'bun:sqlite';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { firstChars, MAY_ONLY, notAllowed, type ModuleContext } from '@goodvibes/contracts';
import { BOARD_COLUMN_NAMES, BOARD_COLUMNS, heldBackLine } from '@goodvibes/contracts/board';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { redactValue } from '@goodvibes/redaction';
import { MOD_CONTRACTS_MIGRATIONS } from './migrations.ts';
import type { NoAnswer } from './missing-verdict.ts';
import { triageInboundForgeItem } from './triage.ts';
import { buildHostExportRedactionContext } from './types.ts';

export const KANBAN_CARD_STATUSES = BOARD_COLUMNS;

export type KanbanCardStatus = (typeof KANBAN_CARD_STATUSES)[number];
export const KanbanCardStatusSchema = z.enum(KANBAN_CARD_STATUSES);

export interface KanbanCardRecord {
  readonly id: string;
  readonly projectId: string;
  readonly contractId: string | null;
  readonly title: string;
  readonly description: string;
  readonly status: KanbanCardStatus;
  readonly priority: number;
  readonly wipGroup: string;
  readonly leaseOwner: string | null;
  readonly hasActiveLease: boolean;
  readonly leaseExpiresAt: number | null;
  readonly version: number;
  readonly sourceRef: string | null;
  readonly tainted: boolean;
  readonly quarantined: boolean;
  readonly quarantineReason: string | null;
  /** The decision model that is set did not check its text, because it failed. */
  readonly unchecked: boolean;
  readonly exposed: boolean;
  readonly turnInputParty: 'owner' | 'other' | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface RawKanbanCardRow {
  readonly id: string;
  readonly project_id: string;
  readonly contract_id: string | null;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly priority: number;
  readonly wip_group: string;
  readonly lease_owner: string | null;
  readonly lease_token: string | null;
  readonly lease_expires_at: number | null;
  readonly version: number;
  readonly source_ref: string | null;
  readonly tainted: number;
  readonly quarantined: number;
  readonly quarantine_reason: string | null;
  readonly unchecked: number;
  readonly exposed: number;
  readonly turn_input_party: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface KanbanBoardOptions {
  readonly defaultWipCap?: number | undefined;
  readonly defaultLeaseTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

export interface CreateKanbanCardInput {
  readonly projectId: string;
  readonly contractId?: string | null | undefined;
  readonly title: string;
  readonly description?: string | undefined;
  readonly status?: KanbanCardStatus | undefined;
  readonly priority?: number | undefined;
  readonly wipGroup?: string | undefined;
  readonly wipCap?: number | undefined;
  readonly sourceRef?: string | null | undefined;
  readonly tainted?: boolean | undefined;
  readonly quarantined?: boolean | undefined;
  readonly quarantineReason?: string | null | undefined;
  readonly unchecked?: boolean | undefined;
  readonly exposed?: boolean | undefined;
  readonly turnInputParty?: 'owner' | 'other' | null | undefined;
}

export interface ListKanbanCardsFilter {
  readonly projectId?: string | undefined;
  readonly contractId?: string | undefined;
  readonly status?: KanbanCardStatus | undefined;
  readonly wipGroup?: string | undefined;
  readonly tainted?: boolean | undefined;
  readonly quarantined?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface MoveKanbanCardInput {
  readonly cardId: string;
  readonly expectedVersion: number;
  readonly status: KanbanCardStatus;
  readonly wipCap?: number | undefined;
  readonly priority?: number | undefined;
  readonly wipGroup?: string | undefined;
  readonly clearLease?: boolean | undefined;
  readonly leaseToken?: string | undefined;
  readonly forceLeaseOverride?: boolean | undefined;
  readonly allowQuarantinedOverride?: boolean | undefined;
}

export type MoveKanbanCardResult =
  | { readonly ok: true; readonly card: KanbanCardRecord }
  | {
      readonly ok: false;
      readonly code:
        | 'NOT_FOUND'
        | 'VERSION_CONFLICT'
        | 'WIP_CAP_EXCEEDED'
        | 'QUARANTINED'
        | 'ALREADY_LEASED'
        | 'LEASE_MISMATCH';
      readonly message: string;
      readonly currentVersion?: number | undefined;
    };

export interface ClaimKanbanCardInput {
  readonly cardId: string;
  readonly workerId: string;
  readonly leaseToken?: string | undefined;
  readonly expectedVersion?: number | undefined;
  readonly wipCap?: number | undefined;
  readonly leaseTtlMs?: number | undefined;
}

export type ClaimKanbanCardResult =
  | { readonly ok: true; readonly card: KanbanCardRecord; readonly leaseToken: string }
  | {
      readonly ok: false;
      readonly code:
        | 'NOT_FOUND'
        | 'VERSION_CONFLICT'
        | 'ALREADY_LEASED'
        | 'WIP_CAP_EXCEEDED'
        | 'QUARANTINED'
        | 'INVALID_STATE';
      readonly message: string;
      readonly currentVersion?: number | undefined;
    };

export interface ReleaseKanbanCardInput {
  readonly cardId: string;
  readonly leaseToken?: string | undefined;
  readonly expectedVersion?: number | undefined;
  readonly nextStatus?: KanbanCardStatus | undefined;
  readonly wipCap?: number | undefined;
  readonly force?: boolean | undefined;
}

export type ReleaseKanbanCardResult =
  | { readonly ok: true; readonly card: KanbanCardRecord }
  | {
      readonly ok: false;
      readonly code: 'NOT_FOUND' | 'VERSION_CONFLICT' | 'LEASE_MISMATCH' | 'QUARANTINED' | 'WIP_CAP_EXCEEDED';
      readonly message: string;
      readonly currentVersion?: number | undefined;
    };

export interface EditKanbanCardInput {
  readonly cardId: string;
  readonly expectedVersion: number;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
}

export type EditKanbanCardResult =
  | { readonly ok: true; readonly card: KanbanCardRecord }
  | {
      readonly ok: false;
      readonly code: 'NOT_FOUND' | 'VERSION_CONFLICT';
      readonly message: string;
      readonly currentVersion?: number | undefined;
    };

const DEFAULT_WIP_CAP = 3;
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1_000;
const MIN_LEASE_TTL_MS = 1_000;
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_LIST_LIMIT = 500;

function isKanbanStatus(raw: string): raw is KanbanCardStatus {
  return (KANBAN_CARD_STATUSES as readonly string[]).includes(raw);
}

export const noSuchCard = (cardId: string): string => `There is no card "${cardId}" on the board.`;
const NEEDS_TITLE = 'A card needs a title.';
const changedMeanwhile = (expected: number, actual: number): string =>
  `The card was changed meanwhile: it is at version ${actual}, not ${expected}.`;
const CHANGED_AT_THE_SAME_TIME = 'The card was changed at the same moment.';
const OTHER_LEASE_TOKEN = 'This leaseToken is not the one that was given out when the card was taken.';
export const heldBack = (reason: string | null): string =>
  `${heldBackLine(reason)} Only the user can move it out of "${BOARD_COLUMN_NAMES.blocked}".`;
const isTakenBy = (row: RawKanbanCardRow): string =>
  `"${row.lease_owner}" has taken the card${row.lease_expires_at === null ? '' : ` until ${new Date(row.lease_expires_at).toISOString()}`}.`;
const tooManyInProgress = (cap: number, projectId: string, wipGroup: string): string =>
  `No more than ${cap} card${cap === 1 ? '' : 's'} can be in progress at once in "${projectId}"${wipGroup === 'default' ? '' : ` (${wipGroup})`}.`;

function filterSql(filter: ListKanbanCardsFilter | undefined): { readonly where: string; readonly params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  const only = (column: string, value: string | number | undefined): void => {
    if (value === undefined || value === '') return;
    clauses.push(`${column} = ?`);
    params.push(value);
  };
  const flag = (value: boolean | undefined): number | undefined => (value === undefined ? undefined : Number(value));
  only('project_id', filter?.projectId?.trim());
  only('contract_id', filter?.contractId?.trim());
  only('status', filter?.status);
  only('wip_group', filter?.wipGroup?.trim());
  only('tainted', flag(filter?.tainted));
  only('quarantined', flag(filter?.quarantined));
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

function timingSafeTokenEqual(expected: string, provided: string): boolean {
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

function rowToCard(row: RawKanbanCardRow, now: number): KanbanCardRecord {
  const status: KanbanCardStatus = isKanbanStatus(row.status) ? row.status : 'backlog';
  const party = row.turn_input_party === 'owner' || row.turn_input_party === 'other'
    ? row.turn_input_party
    : null;
  const hasActiveLease = Boolean(
    row.lease_owner
    && row.lease_token
    && row.lease_expires_at !== null
    && row.lease_expires_at > now,
  );
  return {
    id: row.id,
    projectId: row.project_id,
    contractId: row.contract_id,
    title: row.title,
    description: row.description,
    status,
    priority: row.priority,
    wipGroup: row.wip_group,
    leaseOwner: row.lease_owner,
    hasActiveLease,
    leaseExpiresAt: row.lease_expires_at,
    version: row.version,
    sourceRef: row.source_ref,
    tainted: row.tainted === 1,
    quarantined: row.quarantined === 1,
    quarantineReason: row.quarantine_reason,
    unchecked: row.unchecked === 1,
    exposed: row.exposed === 1,
    turnInputParty: party,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeWipCap(raw: number | undefined, fallback: number): number {
  const n = raw === undefined ? fallback : Math.floor(raw);
  if (!Number.isFinite(n) || n < 1) return 1;
  return n;
}

function normalizeLeaseTtlMs(raw: number | undefined, fallback: number): number {
  const n = raw === undefined ? fallback : Math.floor(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_LEASE_TTL_MS, Math.min(n, MAX_LEASE_TTL_MS));
}

export class KanbanBoardStore {
  readonly defaultWipCap: number;
  /** A card of this project came, went on or was taken. */
  onChanged: ((projectId: string) => void) | undefined;
  private readonly defaultLeaseTtlMs: number;
  private readonly nowFn: () => number;
  /** The projects whose cards changed since the start of what is done as one. */
  private changedTogether: Set<string> | undefined;

  constructor(private readonly db: Database, options?: KanbanBoardOptions) {
    this.defaultWipCap = normalizeWipCap(options?.defaultWipCap, DEFAULT_WIP_CAP);
    this.defaultLeaseTtlMs = normalizeLeaseTtlMs(options?.defaultLeaseTtlMs, DEFAULT_LEASE_TTL_MS);
    this.nowFn = options?.now ?? (() => Date.now());
    runSchemaMigrations(this.db, 'mod-contracts', MOD_CONTRACTS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  /** Several changes as one: all of them, or none when it throws. */
  together<T>(change: () => T): T {
    const changed = new Set<string>();
    this.changedTogether = changed;
    let result: T;
    try {
      result = this.runImmediateTx(change);
    } finally {
      this.changedTogether = undefined;
    }
    for (const projectId of changed) this.tellChanged(projectId);
    return result;
  }

  private tellChanged(projectId: string): void {
    if (this.changedTogether) this.changedTogether.add(projectId);
    else this.onChanged?.(projectId);
  }

  private runImmediateTx<T>(fn: () => T): T {
    if (this.db.inTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction already terminated
      }
      throw err;
    }
  }

  private countActiveInProgress(projectId: string, wipGroup: string, now: number, excludeCardId?: string): number {
    if (excludeCardId) {
      const row = this.db.query<{ cnt: number }, [string, string, number, string]>(
        `SELECT COUNT(*) AS cnt
         FROM mod_kanban_cards
         WHERE project_id = ?
           AND wip_group = ?
           AND status = 'in_progress'
           AND (lease_expires_at IS NULL OR lease_expires_at > ?)
           AND id != ?`,
      ).get(projectId, wipGroup, now, excludeCardId);
      return row?.cnt ?? 0;
    }
    const row = this.db.query<{ cnt: number }, [string, string, number]>(
      `SELECT COUNT(*) AS cnt
       FROM mod_kanban_cards
       WHERE project_id = ?
         AND wip_group = ?
         AND status = 'in_progress'
         AND (lease_expires_at IS NULL OR lease_expires_at > ?)`,
    ).get(projectId, wipGroup, now);
    return row?.cnt ?? 0;
  }

  createCard(input: CreateKanbanCardInput): KanbanCardRecord {
    const projectId = input.projectId.trim();
    if (!projectId) throw new Error('projectId is required');
    const title = input.title.trim();
    if (!title) throw new Error(NEEDS_TITLE);
    const description = (input.description ?? '').trim();
    const quarantined = Boolean(input.quarantined);
    const status: KanbanCardStatus = quarantined ? 'blocked' : (input.status ?? 'backlog');
    const priority = Math.max(-100, Math.min(100, Math.floor(input.priority ?? 0)));
    const wipGroup = firstChars(input.wipGroup?.trim() || 'default', 128);
    const contractId = input.contractId?.trim() || null;
    const sourceRef = firstChars(input.sourceRef?.trim() ?? '', 512) || null;
    const tainted = Boolean(input.tainted || quarantined);
    const exposed = Boolean(input.exposed || quarantined);
    const quarantineReason = firstChars(input.quarantineReason?.trim() ?? '', 512) || null;
    const turnInputParty = input.turnInputParty ?? (tainted ? 'other' : null);
    const id = `kcard_${randomUUID().slice(0, 12)}`;
    const now = this.nowFn();

    const card = this.runImmediateTx(() => {
      if (status === 'in_progress') {
        const cap = normalizeWipCap(input.wipCap, this.defaultWipCap);
        const activeCount = this.countActiveInProgress(projectId, wipGroup, now);
        if (activeCount >= cap) throw new Error(tooManyInProgress(cap, projectId, wipGroup));
      }

      this.db.query(
        `INSERT INTO mod_kanban_cards (
           id, project_id, contract_id, title, description, status, priority, wip_group,
           lease_owner, lease_token, lease_expires_at, version, source_ref,
           tainted, quarantined, quarantine_reason, unchecked, exposed, turn_input_party,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        projectId,
        contractId,
        title,
        description,
        status,
        priority,
        wipGroup,
        sourceRef,
        tainted ? 1 : 0,
        quarantined ? 1 : 0,
        quarantineReason,
        input.unchecked ? 1 : 0,
        exposed ? 1 : 0,
        turnInputParty,
        now,
        now,
      );

      const created = this.getCard(id);
      if (!created) throw new Error('The new card could not be read back.');
      return created;
    });
    this.tellChanged(projectId);
    return card;
  }

  private told<T extends { readonly ok: boolean; readonly card?: KanbanCardRecord }>(result: T): T {
    if (result.ok && result.card) this.tellChanged(result.card.projectId);
    return result;
  }

  /** Rewords a card. */
  editCard(input: EditKanbanCardInput): EditKanbanCardResult {
    const title = input.title?.trim();
    if (title === '') throw new Error(NEEDS_TITLE);
    return this.told(this.runImmediateTx((): EditKanbanCardResult => {
      const existing = this.getCard(input.cardId);
      if (!existing) return { ok: false, code: 'NOT_FOUND', message: noSuchCard(input.cardId) };
      if (existing.version !== input.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: changedMeanwhile(input.expectedVersion, existing.version),
          currentVersion: existing.version,
        };
      }
      this.db.query('UPDATE mod_kanban_cards SET title = ?, description = ?, version = version + 1, updated_at = ? WHERE id = ?')
        .run(title ?? existing.title, input.description?.trim() ?? existing.description, this.nowFn(), existing.id);
      return { ok: true, card: this.getCard(existing.id) ?? existing };
    }));
  }

  /** Takes a card off the board for good, and gives what it was. */
  deleteCard(cardId: string): KanbanCardRecord | null {
    const card = this.runImmediateTx(() => {
      const existing = this.getCard(cardId);
      if (existing) this.db.query('DELETE FROM mod_kanban_cards WHERE id = ?').run(cardId);
      return existing;
    });
    if (card) this.tellChanged(card.projectId);
    return card;
  }

  getCard(id: string): KanbanCardRecord | null {
    const row = this.db.query<RawKanbanCardRow, [string]>(
      'SELECT * FROM mod_kanban_cards WHERE id = ?',
    ).get(id);
    return row ? rowToCard(row, this.nowFn()) : null;
  }

  listCards(filter?: ListKanbanCardsFilter): KanbanCardRecord[] {
    const { where, params } = filterSql(filter);
    const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(filter?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));
    const now = this.nowFn();
    const rows = this.db.query<RawKanbanCardRow, Array<string | number>>(
      `SELECT * FROM mod_kanban_cards ${where} ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    return rows.map((row) => rowToCard(row, now));
  }

  countCards(filter?: ListKanbanCardsFilter): number {
    const { where, params } = filterSql(filter);
    return this.db.query<{ readonly cnt: number }, Array<string | number>>(
      `SELECT COUNT(*) AS cnt FROM mod_kanban_cards ${where}`,
    ).get(...params)?.cnt ?? 0;
  }

  moveCard(input: MoveKanbanCardInput): MoveKanbanCardResult {
    const now = this.nowFn();
    return this.told(this.runImmediateTx((): MoveKanbanCardResult => {
      const existing = this.db.query<RawKanbanCardRow, [string]>(
        'SELECT * FROM mod_kanban_cards WHERE id = ?',
      ).get(input.cardId);
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', message: noSuchCard(input.cardId) };
      }
      if (existing.version !== input.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: changedMeanwhile(input.expectedVersion, existing.version),
          currentVersion: existing.version,
        };
      }
      if (existing.quarantined === 1 && input.status !== 'blocked' && !input.allowQuarantinedOverride) {
        return {
          ok: false,
          code: 'QUARANTINED',
          message: heldBack(existing.quarantine_reason),
          currentVersion: existing.version,
        };
      }
      const nextWipGroup = input.wipGroup?.trim() ? firstChars(input.wipGroup.trim(), 128) : existing.wip_group;
      const hasActiveLease = Boolean(
        existing.lease_owner
        && existing.lease_expires_at !== null
        && existing.lease_expires_at > now,
      );
      const shouldClearLease = Boolean(input.clearLease) || input.status !== 'in_progress';
      const changesWipGroup = nextWipGroup !== existing.wip_group;
      if (hasActiveLease && (shouldClearLease || changesWipGroup)) {
        const hasValidToken = Boolean(
          input.leaseToken
          && existing.lease_token
          && timingSafeTokenEqual(existing.lease_token, input.leaseToken),
        );
        if (!hasValidToken && !input.forceLeaseOverride) {
          return {
            ok: false,
            code: input.leaseToken ? 'LEASE_MISMATCH' : 'ALREADY_LEASED',
            message: input.leaseToken
              ? OTHER_LEASE_TOKEN
              : `${isTakenBy(existing)} Moving it takes the leaseToken they were given, or forceLeaseOverride.`,
            currentVersion: existing.version,
          };
        }
      }
      if (input.status === 'in_progress') {
        const cap = normalizeWipCap(input.wipCap, this.defaultWipCap);
        const activeCount = this.countActiveInProgress(existing.project_id, nextWipGroup, now, existing.id);
        if (activeCount >= cap) {
          return {
            ok: false,
            code: 'WIP_CAP_EXCEEDED',
            message: tooManyInProgress(cap, existing.project_id, nextWipGroup),
            currentVersion: existing.version,
          };
        }
      }

      const nextPriority = input.priority !== undefined
        ? Math.max(-100, Math.min(100, Math.floor(input.priority)))
        : existing.priority;
      const nextLeaseOwner = shouldClearLease ? null : existing.lease_owner;
      const nextLeaseToken = shouldClearLease ? null : existing.lease_token;
      const nextLeaseExpiresAt = shouldClearLease ? null : existing.lease_expires_at;
      const nextQuarantined = input.allowQuarantinedOverride ? 0 : existing.quarantined;

      const updated = this.db.query(
        `UPDATE mod_kanban_cards
         SET status = ?,
             priority = ?,
             wip_group = ?,
             lease_owner = ?,
             lease_token = ?,
             lease_expires_at = ?,
             quarantined = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND version = ?`,
      ).run(
        input.status,
        nextPriority,
        nextWipGroup,
        nextLeaseOwner,
        nextLeaseToken,
        nextLeaseExpiresAt,
        nextQuarantined,
        now,
        input.cardId,
        input.expectedVersion,
      );
      if (updated.changes === 0) {
        const latest = this.db.query<{ version: number }, [string]>(
          'SELECT version FROM mod_kanban_cards WHERE id = ?',
        ).get(input.cardId);
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: CHANGED_AT_THE_SAME_TIME,
          ...(latest ? { currentVersion: latest.version } : {}),
        };
      }
      const card = this.getCard(input.cardId);
      if (!card) {
        return { ok: false, code: 'NOT_FOUND', message: noSuchCard(input.cardId) };
      }
      return { ok: true, card };
    }));
  }

  claimCard(input: ClaimKanbanCardInput): ClaimKanbanCardResult {
    const workerId = input.workerId.trim();
    if (!workerId) throw new Error('Say who takes the card (workerId).');
    const now = this.nowFn();
    const ttlMs = normalizeLeaseTtlMs(input.leaseTtlMs, this.defaultLeaseTtlMs);
    const leaseToken = `lease_${randomUUID().replace(/-/g, '')}`;
    const leaseExpiresAt = now + ttlMs;

    return this.told(this.runImmediateTx((): ClaimKanbanCardResult => {
      const existing = this.db.query<RawKanbanCardRow, [string]>(
        'SELECT * FROM mod_kanban_cards WHERE id = ?',
      ).get(input.cardId);
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', message: noSuchCard(input.cardId) };
      }
      if (existing.quarantined === 1) {
        return {
          ok: false,
          code: 'QUARANTINED',
          message: heldBack(existing.quarantine_reason),
          currentVersion: existing.version,
        };
      }
      if (existing.status === 'blocked' || existing.status === 'done') {
        return {
          ok: false,
          code: 'INVALID_STATE',
          message: `Nobody can take a card that is under "${BOARD_COLUMN_NAMES[existing.status]}".`,
          currentVersion: existing.version,
        };
      }
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: changedMeanwhile(input.expectedVersion, existing.version),
          currentVersion: existing.version,
        };
      }
      const hasActiveLease = Boolean(
        existing.lease_owner
        && existing.lease_expires_at !== null
        && existing.lease_expires_at > now,
      );
      if (hasActiveLease) {
        const canRenew = existing.lease_owner === workerId
          && Boolean(input.leaseToken)
          && Boolean(existing.lease_token)
          && timingSafeTokenEqual(existing.lease_token!, input.leaseToken!);
        if (!canRenew) {
          return {
            ok: false,
            code: 'ALREADY_LEASED',
            message: isTakenBy(existing),
            currentVersion: existing.version,
          };
        }
      }

      const cap = normalizeWipCap(input.wipCap, this.defaultWipCap);
      const activeCount = this.countActiveInProgress(existing.project_id, existing.wip_group, now, existing.id);
      if (activeCount >= cap) {
        return {
          ok: false,
          code: 'WIP_CAP_EXCEEDED',
          message: tooManyInProgress(cap, existing.project_id, existing.wip_group),
          currentVersion: existing.version,
        };
      }

      const targetVersion = input.expectedVersion ?? existing.version;
      const updated = hasActiveLease
        ? this.db.query(
            `UPDATE mod_kanban_cards
             SET status = 'in_progress',
                 lease_owner = ?,
                 lease_token = ?,
                 lease_expires_at = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ?
               AND version = ?
               AND quarantined = 0
               AND status NOT IN ('blocked', 'done')
               AND lease_owner = ?
               AND lease_token = ?`,
          ).run(
            workerId,
            leaseToken,
            leaseExpiresAt,
            now,
            input.cardId,
            targetVersion,
            workerId,
            existing.lease_token,
          )
        : this.db.query(
            `UPDATE mod_kanban_cards
             SET status = 'in_progress',
                 lease_owner = ?,
                 lease_token = ?,
                 lease_expires_at = ?,
                 version = version + 1,
                 updated_at = ?
             WHERE id = ?
               AND version = ?
               AND quarantined = 0
               AND status NOT IN ('blocked', 'done')
               AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)`,
          ).run(
            workerId,
            leaseToken,
            leaseExpiresAt,
            now,
            input.cardId,
            targetVersion,
            now,
          );
      if (updated.changes === 0) {
        const latest = this.db.query<{ version: number }, [string]>(
          'SELECT version FROM mod_kanban_cards WHERE id = ?',
        ).get(input.cardId);
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: CHANGED_AT_THE_SAME_TIME,
          ...(latest ? { currentVersion: latest.version } : {}),
        };
      }
      const card = this.getCard(input.cardId);
      if (!card) {
        return { ok: false, code: 'NOT_FOUND', message: noSuchCard(input.cardId) };
      }
      return { ok: true, card, leaseToken };
    }));
  }

  releaseCard(input: ReleaseKanbanCardInput): ReleaseKanbanCardResult {
    const now = this.nowFn();
    return this.told(this.runImmediateTx((): ReleaseKanbanCardResult => {
      const existing = this.db.query<RawKanbanCardRow, [string]>(
        'SELECT * FROM mod_kanban_cards WHERE id = ?',
      ).get(input.cardId);
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', message: noSuchCard(input.cardId) };
      }
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: changedMeanwhile(input.expectedVersion, existing.version),
          currentVersion: existing.version,
        };
      }
      if (!input.force) {
        if (!input.leaseToken || !existing.lease_token || !timingSafeTokenEqual(existing.lease_token, input.leaseToken)) {
          return {
            ok: false,
            code: 'LEASE_MISMATCH',
            message: OTHER_LEASE_TOKEN,
            currentVersion: existing.version,
          };
        }
        if (existing.lease_expires_at !== null && existing.lease_expires_at <= now) {
          return {
            ok: false,
            code: 'LEASE_MISMATCH',
            message: 'The time the card was taken for is over.',
            currentVersion: existing.version,
          };
        }
      }
      const nextStatus: KanbanCardStatus = input.nextStatus ?? 'ready';
      if (existing.quarantined === 1 && nextStatus !== 'blocked') {
        return {
          ok: false,
          code: 'QUARANTINED',
          message: heldBack(existing.quarantine_reason),
          currentVersion: existing.version,
        };
      }
      if (nextStatus === 'in_progress') {
        const cap = normalizeWipCap(input.wipCap, this.defaultWipCap);
        const activeCount = this.countActiveInProgress(existing.project_id, existing.wip_group, now, existing.id);
        if (activeCount >= cap) {
          return {
            ok: false,
            code: 'WIP_CAP_EXCEEDED',
            message: tooManyInProgress(cap, existing.project_id, existing.wip_group),
            currentVersion: existing.version,
          };
        }
      }

      const targetVersion = input.expectedVersion ?? existing.version;
      const updated = this.db.query(
        `UPDATE mod_kanban_cards
         SET status = ?,
             lease_owner = NULL,
             lease_token = NULL,
             lease_expires_at = NULL,
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND version = ?`,
      ).run(nextStatus, now, input.cardId, targetVersion);
      if (updated.changes === 0) {
        const latest = this.db.query<{ version: number }, [string]>(
          'SELECT version FROM mod_kanban_cards WHERE id = ?',
        ).get(input.cardId);
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: CHANGED_AT_THE_SAME_TIME,
          ...(latest ? { currentVersion: latest.version } : {}),
        };
      }
      const card = this.getCard(input.cardId);
      if (!card) {
        return { ok: false, code: 'NOT_FOUND', message: noSuchCard(input.cardId) };
      }
      return { ok: true, card };
    }));
  }
}

export interface RegisterKanbanRpcDeps {
  readonly getBoard: () => KanbanBoardStore;
  readonly isPeer: () => boolean;
  readonly isAdmin?: (() => boolean) | undefined;
  readonly shouldStripHostPaths?: (() => boolean) | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  /** Why there is no port. */
  readonly withoutModel: () => NoAnswer;
  /** Ends what is asked when the module is switched off. */
  readonly signal: AbortSignal;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly declaredSecrets?: (() => readonly string[]) | undefined;
}

export function registerKanbanRpcs(ctx: ModuleContext, deps: RegisterKanbanRpcDeps): void {
  const shouldRedactExport = (): boolean =>
    deps.isPeer() || Boolean(deps.shouldStripHostPaths?.()) || !deps.isAdmin?.();
  const redactCardExport = (card: KanbanCardRecord): KanbanCardRecord =>
    redactValue(card, 'export', buildHostExportRedactionContext()) as KanbanCardRecord;
  const wipCapFor = (asked: number | undefined): number | undefined =>
    asked === undefined || deps.isAdmin?.() ? asked : Math.min(asked, deps.getBoard().defaultWipCap);

  ctx.registerRpc({
    method: 'kanban.cards.list',
    riskClass: 'read',
    description: 'List the cards of the board, all or those of a project, contract, column or group. The answer says how many there are; read on with `offset`.',
    inputSchema: z.object({
      projectId: z.string().min(1).optional(),
      contractId: z.string().min(1).optional(),
      status: KanbanCardStatusSchema.optional(),
      wipGroup: z.string().min(1).max(128).optional(),
      tainted: z.boolean().optional(),
      quarantined: z.boolean().optional(),
      limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
      offset: z.number().int().min(0).optional(),
    }).optional(),
    handler: async (p) => {
      const board = deps.getBoard();
      const cards = board.listCards(p);
      return {
        cards: shouldRedactExport()
          ? (redactValue(cards, 'export', buildHostExportRedactionContext()) as KanbanCardRecord[])
          : cards,
        total: board.countCards(p),
      };
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.create',
    riskClass: 'write',
    description: 'Put a new card on the board',
    inputSchema: z.object({
      projectId: z.string().trim().min(1).max(256),
      contractId: z.string().trim().min(1).max(256).nullable().optional(),
      title: z.string().trim().min(1),
      description: z.string().optional(),
      status: KanbanCardStatusSchema.optional(),
      wipCap: z.number().int().min(1).optional(),
      priority: z.number().int().min(-100).max(100).optional(),
      wipGroup: z.string().trim().min(1).max(128).optional(),
      sourceRef: z.string().trim().min(1).max(512).nullable().optional(),
      tainted: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw notAllowed(MAY_ONLY.ofOtherComputer);
      return deps.getBoard().createCard({ ...p, wipCap: wipCapFor(p.wipCap) });
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.move',
    riskClass: 'write',
    description: 'Move a card to another column of the board',
    inputSchema: z.object({
      cardId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      status: KanbanCardStatusSchema,
      wipCap: z.number().int().min(1).optional(),
      priority: z.number().int().min(-100).max(100).optional(),
      wipGroup: z.string().trim().min(1).max(128).optional(),
      clearLease: z.boolean().optional(),
      leaseToken: z.string().min(1).max(256).optional(),
      forceLeaseOverride: z.boolean().optional(),
      allowQuarantinedOverride: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw notAllowed(MAY_ONLY.ofOtherComputer);
      if ((p.allowQuarantinedOverride || p.forceLeaseOverride) && !deps.isAdmin?.()) throw notAllowed(MAY_ONLY.chats);
      const result = deps.getBoard().moveCard({ ...p, wipCap: wipCapFor(p.wipCap) });
      if (result.ok && shouldRedactExport()) {
        return { ...result, card: redactCardExport(result.card) };
      }
      return result;
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.edit',
    riskClass: 'write',
    description: 'Change the title or the description of a card of the board',
    inputSchema: z.object({
      cardId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      title: z.string().trim().min(1).optional(),
      description: z.string().optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw notAllowed(MAY_ONLY.ofOtherComputer);
      const result = deps.getBoard().editCard(p);
      return result.ok && shouldRedactExport() ? { ...result, card: redactCardExport(result.card) } : result;
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.delete',
    riskClass: 'write',
    description: 'Delete a card of the board',
    inputSchema: z.object({ cardId: z.string().min(1) }),
    handler: async ({ cardId }) => {
      if (deps.isPeer()) throw notAllowed(MAY_ONLY.ofOtherComputer);
      return { deleted: deps.getBoard().deleteCard(cardId) !== null };
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.claim',
    riskClass: 'write',
    description: 'Take a card of the board for a while, so that no other agent takes it. The answer has the leaseToken for moving it on or giving it back.',
    inputSchema: z.object({
      cardId: z.string().min(1),
      workerId: z.string().trim().min(1).max(256),
      leaseToken: z.string().min(1).max(256).optional(),
      expectedVersion: z.number().int().min(1).optional(),
      wipCap: z.number().int().min(1).optional(),
      leaseTtlMs: z.number().int().min(MIN_LEASE_TTL_MS).max(MAX_LEASE_TTL_MS).optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw notAllowed(MAY_ONLY.ofOtherComputer);
      const result = deps.getBoard().claimCard({ ...p, wipCap: wipCapFor(p.wipCap) });
      if (result.ok && shouldRedactExport()) {
        return { ...result, card: redactCardExport(result.card) };
      }
      return result;
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.release',
    riskClass: 'write',
    description: 'Give a card back that was taken, and put it under the next column',
    inputSchema: z.object({
      cardId: z.string().min(1),
      leaseToken: z.string().min(1).optional(),
      expectedVersion: z.number().int().min(1).optional(),
      nextStatus: KanbanCardStatusSchema.optional(),
      wipCap: z.number().int().min(1).optional(),
      force: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw notAllowed(MAY_ONLY.ofOtherComputer);
      if (p.force && !deps.isAdmin?.()) throw notAllowed(MAY_ONLY.chats);
      const result = deps.getBoard().releaseCard({ ...p, wipCap: wipCapFor(p.wipCap) });
      if (result.ok && shouldRedactExport()) {
        return { ...result, card: redactCardExport(result.card) };
      }
      return result;
    },
  });

  ctx.registerRpc({
    method: 'kanban.triage.ingest',
    riskClass: 'write',
    description: 'Put a pull request or an issue on the board to be sorted. Its text is checked first; one that looks like instructions to an agent is held back.',
    inputSchema: z.object({
      projectId: z.string().trim().min(1).max(256),
      contractId: z.string().trim().min(1).max(256).nullable().optional(),
      forge: z.enum(['github', 'gitlab', 'forgejo', 'bitbucket', 'azure-devops', 'generic']),
      kind: z.enum(['pr', 'issue']),
      repo: z.string().trim().min(1).max(256),
      number: z.union([z.number().int().positive(), z.string().trim().min(1).max(64)]),
      title: z.string().min(1),
      body: z.string().optional(),
      author: z.string().trim().min(1).max(256),
      comments: z.array(z.object({
        author: z.string().trim().min(1).max(256),
        body: z.string().max(32_768),
      })).max(100).optional(),
      labels: z.array(z.string().max(128)).max(50).optional(),
      url: z.string().max(2_048).optional(),
      priority: z.number().int().min(-100).max(100).optional(),
      wipGroup: z.string().trim().min(1).max(128).optional(),
      sessionId: z.string().trim().min(1).max(256).optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw notAllowed(MAY_ONLY.ofOtherComputer);
      const judgmentPort = deps.judgmentPort?.();
      const { why, modelFailed } = deps.withoutModel();
      // The board is asked for once the text is checked: by then it can be switched off.
      return triageInboundForgeItem({ createCard: (card) => deps.getBoard().createCard(card) }, p, {
        judgmentPort,
        whyNotAsked: modelFailed ? why : undefined,
        exposure: deps.exposure,
        taintLedger: deps.taintLedger,
        declaredSecrets: deps.declaredSecrets,
        signal: deps.signal,
      });
    },
  });
}
