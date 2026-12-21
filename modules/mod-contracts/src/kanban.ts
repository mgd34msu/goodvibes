import type { Database } from 'bun:sqlite';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { MOD_CONTRACTS_MIGRATIONS } from './migrations.ts';
import { triageInboundForgeItem, type ForgeTriageScreener } from './triage.ts';
import { buildHostExportRedactionContext } from './types.ts';

export const KANBAN_CARD_STATUSES = [
  'backlog',
  'triage',
  'ready',
  'in_progress',
  'review',
  'done',
  'blocked',
] as const;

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
  readonly exposed: number;
  readonly turn_input_party: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface KanbanBoardOptions {
  readonly defaultWipCap?: number | undefined;
  readonly defaultLeaseTtlMs?: number | undefined;
  readonly declaredSecrets?: (() => readonly string[]) | undefined;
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

const DEFAULT_WIP_CAP = 3;
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1_000;
const MIN_LEASE_TTL_MS = 1_000;
const MAX_LEASE_TTL_MS = 24 * 60 * 60 * 1_000;
const MAX_TITLE_CHARS = 512;
const MAX_DESCRIPTION_CHARS = 65_536;
const MAX_LIST_LIMIT = 500;

function isKanbanStatus(raw: string): raw is KanbanCardStatus {
  return (KANBAN_CARD_STATUSES as readonly string[]).includes(raw);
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
    exposed: row.exposed === 1,
    turnInputParty: party,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeWipCap(raw: number | undefined, fallback: number): number {
  const n = raw === undefined ? fallback : Math.floor(raw);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 1_000);
}

function normalizeLeaseTtlMs(raw: number | undefined, fallback: number): number {
  const n = raw === undefined ? fallback : Math.floor(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_LEASE_TTL_MS, Math.min(n, MAX_LEASE_TTL_MS));
}

export class KanbanBoardStore {
  readonly defaultWipCap: number;
  private readonly defaultLeaseTtlMs: number;
  private readonly declaredSecrets?: (() => readonly string[]) | undefined;
  private readonly nowFn: () => number;

  constructor(private readonly db: Database, options?: KanbanBoardOptions) {
    this.defaultWipCap = normalizeWipCap(options?.defaultWipCap, DEFAULT_WIP_CAP);
    this.defaultLeaseTtlMs = normalizeLeaseTtlMs(options?.defaultLeaseTtlMs, DEFAULT_LEASE_TTL_MS);
    this.declaredSecrets = options?.declaredSecrets;
    this.nowFn = options?.now ?? (() => Date.now());
    runSchemaMigrations(this.db, 'mod-contracts', MOD_CONTRACTS_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
  }

  private runImmediateTx<T>(fn: () => T): T {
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
    const extraSecrets = this.declaredSecrets?.();
    const title = redactLocalText(input.title.trim(), extraSecrets).slice(0, MAX_TITLE_CHARS);
    if (!title) throw new Error('Kanban card title is required');
    const description = redactLocalText((input.description ?? '').trim(), extraSecrets).slice(0, MAX_DESCRIPTION_CHARS);
    const quarantined = Boolean(input.quarantined);
    const status: KanbanCardStatus = quarantined ? 'blocked' : (input.status ?? 'backlog');
    const priority = Math.max(-100, Math.min(100, Math.floor(input.priority ?? 0)));
    const wipGroup = (input.wipGroup?.trim() || 'default').slice(0, 128);
    const contractId = input.contractId?.trim() || null;
    const sourceRef = input.sourceRef?.trim() ? redactLocalText(input.sourceRef.trim(), extraSecrets).slice(0, 512) : null;
    const tainted = Boolean(input.tainted || quarantined);
    const exposed = Boolean(input.exposed || quarantined);
    const quarantineReason = input.quarantineReason?.trim()
      ? redactLocalText(input.quarantineReason.trim(), extraSecrets).slice(0, 512)
      : null;
    const turnInputParty = input.turnInputParty ?? (tainted ? 'other' : null);
    const id = `kcard_${randomUUID().slice(0, 12)}`;
    const now = this.nowFn();

    return this.runImmediateTx(() => {
      if (status === 'in_progress') {
        const cap = normalizeWipCap(input.wipCap, this.defaultWipCap);
        const activeCount = this.countActiveInProgress(projectId, wipGroup, now);
        if (activeCount >= cap) {
          throw new Error(`WIP cap (${cap}) exceeded for project "${projectId}" group "${wipGroup}"`);
        }
      }

      this.db.query(
        `INSERT INTO mod_kanban_cards (
           id, project_id, contract_id, title, description, status, priority, wip_group,
           lease_owner, lease_token, lease_expires_at, version, source_ref,
           tainted, quarantined, quarantine_reason, exposed, turn_input_party,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        exposed ? 1 : 0,
        turnInputParty,
        now,
        now,
      );

      const created = this.getCard(id);
      if (!created) throw new Error('Failed to load newly created Kanban card');
      return created;
    });
  }

  getCard(id: string): KanbanCardRecord | null {
    const row = this.db.query<RawKanbanCardRow, [string]>(
      'SELECT * FROM mod_kanban_cards WHERE id = ?',
    ).get(id);
    return row ? rowToCard(row, this.nowFn()) : null;
  }

  listCards(filter?: ListKanbanCardsFilter): KanbanCardRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter?.projectId) {
      clauses.push('project_id = ?');
      params.push(filter.projectId.trim());
    }
    if (filter?.contractId) {
      clauses.push('contract_id = ?');
      params.push(filter.contractId.trim());
    }
    if (filter?.status) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter?.wipGroup) {
      clauses.push('wip_group = ?');
      params.push(filter.wipGroup.trim());
    }
    if (filter?.tainted !== undefined) {
      clauses.push('tainted = ?');
      params.push(filter.tainted ? 1 : 0);
    }
    if (filter?.quarantined !== undefined) {
      clauses.push('quarantined = ?');
      params.push(filter.quarantined ? 1 : 0);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(filter?.limit ?? 100)));
    params.push(limit);
    const now = this.nowFn();
    const rows = this.db.query<RawKanbanCardRow, Array<string | number>>(
      `SELECT * FROM mod_kanban_cards ${whereSql} ORDER BY priority DESC, created_at ASC LIMIT ?`,
    ).all(...params);
    return rows.map((row) => rowToCard(row, now));
  }

  moveCard(input: MoveKanbanCardInput): MoveKanbanCardResult {
    const now = this.nowFn();
    return this.runImmediateTx(() => {
      const existing = this.db.query<RawKanbanCardRow, [string]>(
        'SELECT * FROM mod_kanban_cards WHERE id = ?',
      ).get(input.cardId);
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', message: `Kanban card "${input.cardId}" not found` };
      }
      if (existing.version !== input.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: `Version mismatch for "${input.cardId}" (expected ${input.expectedVersion}, actual ${existing.version})`,
          currentVersion: existing.version,
        };
      }
      if (existing.quarantined === 1 && input.status !== 'blocked' && !input.allowQuarantinedOverride) {
        return {
          ok: false,
          code: 'QUARANTINED',
          message: `Refused moving quarantined card "${input.cardId}" out of blocked status without explicit owner override`,
          currentVersion: existing.version,
        };
      }
      const nextWipGroup = input.wipGroup?.trim() ? input.wipGroup.trim().slice(0, 128) : existing.wip_group;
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
              ? `Lease token mismatch for actively leased card "${input.cardId}"`
              : `Card "${input.cardId}" is actively leased by "${existing.lease_owner}" until ${existing.lease_expires_at}; provide matching leaseToken or forceLeaseOverride`,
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
            message: `WIP cap (${cap}) exceeded for project "${existing.project_id}" group "${nextWipGroup}"`,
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
          message: `Concurrent modification on card "${input.cardId}"`,
          ...(latest ? { currentVersion: latest.version } : {}),
        };
      }
      const card = this.getCard(input.cardId);
      if (!card) {
        return { ok: false, code: 'NOT_FOUND', message: `Kanban card "${input.cardId}" disappeared after update` };
      }
      return { ok: true, card };
    });
  }

  claimCard(input: ClaimKanbanCardInput): ClaimKanbanCardResult {
    const workerId = input.workerId.trim();
    if (!workerId) throw new Error('workerId is required to claim a Kanban card');
    const now = this.nowFn();
    const ttlMs = normalizeLeaseTtlMs(input.leaseTtlMs, this.defaultLeaseTtlMs);
    const leaseToken = `lease_${randomUUID().replace(/-/g, '')}`;
    const leaseExpiresAt = now + ttlMs;

    return this.runImmediateTx(() => {
      const existing = this.db.query<RawKanbanCardRow, [string]>(
        'SELECT * FROM mod_kanban_cards WHERE id = ?',
      ).get(input.cardId);
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', message: `Kanban card "${input.cardId}" not found` };
      }
      if (existing.quarantined === 1) {
        return {
          ok: false,
          code: 'QUARANTINED',
          message: `Refused claiming quarantined card "${input.cardId}" (${existing.quarantine_reason ?? 'quarantined'})`,
          currentVersion: existing.version,
        };
      }
      if (existing.status === 'blocked' || existing.status === 'done') {
        return {
          ok: false,
          code: 'INVALID_STATE',
          message: `Cannot claim card "${input.cardId}" in terminal/blocked status "${existing.status}"`,
          currentVersion: existing.version,
        };
      }
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: `Version mismatch for "${input.cardId}" (expected ${input.expectedVersion}, actual ${existing.version})`,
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
            message: `Card "${input.cardId}" is actively leased by "${existing.lease_owner}" until ${existing.lease_expires_at}`,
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
          message: `WIP cap (${cap}) reached for project "${existing.project_id}" group "${existing.wip_group}"`,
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
          message: `CAS claim race lost for card "${input.cardId}"`,
          ...(latest ? { currentVersion: latest.version } : {}),
        };
      }
      const card = this.getCard(input.cardId);
      if (!card) {
        return { ok: false, code: 'NOT_FOUND', message: `Kanban card "${input.cardId}" disappeared after claim` };
      }
      return { ok: true, card, leaseToken };
    });
  }

  releaseCard(input: ReleaseKanbanCardInput): ReleaseKanbanCardResult {
    const now = this.nowFn();
    return this.runImmediateTx(() => {
      const existing = this.db.query<RawKanbanCardRow, [string]>(
        'SELECT * FROM mod_kanban_cards WHERE id = ?',
      ).get(input.cardId);
      if (!existing) {
        return { ok: false, code: 'NOT_FOUND', message: `Kanban card "${input.cardId}" not found` };
      }
      if (input.expectedVersion !== undefined && existing.version !== input.expectedVersion) {
        return {
          ok: false,
          code: 'VERSION_CONFLICT',
          message: `Version mismatch for "${input.cardId}" (expected ${input.expectedVersion}, actual ${existing.version})`,
          currentVersion: existing.version,
        };
      }
      if (!input.force) {
        if (!input.leaseToken || !existing.lease_token || !timingSafeTokenEqual(existing.lease_token, input.leaseToken)) {
          return {
            ok: false,
            code: 'LEASE_MISMATCH',
            message: `Lease token mismatch for card "${input.cardId}"`,
            currentVersion: existing.version,
          };
        }
        if (existing.lease_expires_at !== null && existing.lease_expires_at <= now) {
          return {
            ok: false,
            code: 'LEASE_MISMATCH',
            message: `Lease for card "${input.cardId}" has expired`,
            currentVersion: existing.version,
          };
        }
      }
      const nextStatus: KanbanCardStatus = input.nextStatus ?? 'ready';
      if (existing.quarantined === 1 && nextStatus !== 'blocked') {
        return {
          ok: false,
          code: 'QUARANTINED',
          message: `Quarantined card "${input.cardId}" cannot transition to "${nextStatus}"`,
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
            message: `WIP cap (${cap}) exceeded for project "${existing.project_id}" group "${existing.wip_group}"`,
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
          message: `CAS release conflict for card "${input.cardId}"`,
          ...(latest ? { currentVersion: latest.version } : {}),
        };
      }
      const card = this.getCard(input.cardId);
      if (!card) {
        return { ok: false, code: 'NOT_FOUND', message: `Kanban card "${input.cardId}" disappeared after release` };
      }
      return { ok: true, card };
    });
  }
}

export interface RegisterKanbanRpcDeps {
  readonly getBoard: () => KanbanBoardStore;
  readonly isPeer: () => boolean;
  readonly isAdmin?: (() => boolean) | undefined;
  readonly shouldStripHostPaths?: (() => boolean) | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly screenUntrustedContent?: ForgeTriageScreener | undefined;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly declaredSecrets?: (() => readonly string[]) | undefined;
}

export function registerKanbanRpcs(ctx: ModuleContext, deps: RegisterKanbanRpcDeps): void {
  const shouldRedactExport = (): boolean =>
    deps.isPeer() || Boolean(deps.shouldStripHostPaths?.()) || !deps.isAdmin?.();
  const redactCardExport = (card: KanbanCardRecord): KanbanCardRecord =>
    redactValue(
      card,
      'export',
      buildHostExportRedactionContext(deps.declaredSecrets?.()),
    ) as KanbanCardRecord;

  ctx.registerRpc({
    method: 'kanban.cards.list',
    riskClass: 'read',
    description: 'List Kanban cards filtered by project, contract, status, or WIP group',
    inputSchema: z.object({
      projectId: z.string().min(1).optional(),
      contractId: z.string().min(1).optional(),
      status: KanbanCardStatusSchema.optional(),
      wipGroup: z.string().min(1).max(128).optional(),
      tainted: z.boolean().optional(),
      quarantined: z.boolean().optional(),
      limit: z.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
    }).optional(),
    handler: async (p) => {
      const cards = deps.getBoard().listCards(p);
      return {
        cards: shouldRedactExport()
          ? (redactValue(
              cards,
              'export',
              buildHostExportRedactionContext(deps.declaredSecrets?.()),
            ) as KanbanCardRecord[])
          : cards,
      };
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.create',
    riskClass: 'write',
    description: 'Create a Kanban card tracked with optimistic version CAS',
    inputSchema: z.object({
      projectId: z.string().trim().min(1).max(256),
      contractId: z.string().trim().min(1).max(256).nullable().optional(),
      title: z.string().trim().min(1).max(MAX_TITLE_CHARS),
      description: z.string().max(MAX_DESCRIPTION_CHARS).optional(),
      status: KanbanCardStatusSchema.optional(),
      priority: z.number().int().min(-100).max(100).optional(),
      wipGroup: z.string().trim().min(1).max(128).optional(),
      sourceRef: z.string().trim().min(1).max(512).nullable().optional(),
      tainted: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw new Error('Peer callers cannot create Kanban cards directly.');
      return deps.getBoard().createCard(p);
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.move',
    riskClass: 'write',
    description: 'Move a Kanban card between columns using SQLite version CAS and WIP cap checks',
    inputSchema: z.object({
      cardId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      status: KanbanCardStatusSchema,
      wipCap: z.number().int().min(1).max(1_000).optional(),
      priority: z.number().int().min(-100).max(100).optional(),
      wipGroup: z.string().trim().min(1).max(128).optional(),
      clearLease: z.boolean().optional(),
      leaseToken: z.string().min(1).max(256).optional(),
      forceLeaseOverride: z.boolean().optional(),
      allowQuarantinedOverride: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw new Error('Peer callers cannot mutate Kanban cards.');
      if (p.allowQuarantinedOverride && !deps.isAdmin?.()) {
        throw new Error('Only owner/admin callers can override quarantine on a Kanban card.');
      }
      if (p.forceLeaseOverride && !deps.isAdmin?.()) {
        throw new Error('Only owner/admin callers can force-override an active Kanban lease.');
      }
      const board = deps.getBoard();
      const clampedWipCap = p.wipCap !== undefined && !deps.isAdmin?.()
        ? Math.min(p.wipCap, board.defaultWipCap)
        : p.wipCap;
      const result = board.moveCard({ ...p, ...(clampedWipCap !== undefined ? { wipCap: clampedWipCap } : {}) });
      if (result.ok && shouldRedactExport()) {
        return { ...result, card: redactCardExport(result.card) };
      }
      return result;
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.claim',
    riskClass: 'write',
    description: 'Atomically claim a Kanban card worker lease via SQLite CAS while enforcing WIP caps',
    inputSchema: z.object({
      cardId: z.string().min(1),
      workerId: z.string().trim().min(1).max(256),
      leaseToken: z.string().min(1).max(256).optional(),
      expectedVersion: z.number().int().min(1).optional(),
      wipCap: z.number().int().min(1).max(1_000).optional(),
      leaseTtlMs: z.number().int().min(MIN_LEASE_TTL_MS).max(MAX_LEASE_TTL_MS).optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw new Error('Peer callers cannot claim Kanban leases.');
      const board = deps.getBoard();
      const clampedWipCap = p.wipCap !== undefined && !deps.isAdmin?.()
        ? Math.min(p.wipCap, board.defaultWipCap)
        : p.wipCap;
      const result = board.claimCard({ ...p, ...(clampedWipCap !== undefined ? { wipCap: clampedWipCap } : {}) });
      if (result.ok && shouldRedactExport()) {
        return { ...result, card: redactCardExport(result.card) };
      }
      return result;
    },
  });

  ctx.registerRpc({
    method: 'kanban.cards.release',
    riskClass: 'write',
    description: 'Release a claimed Kanban card lease and move it to the next workflow status',
    inputSchema: z.object({
      cardId: z.string().min(1),
      leaseToken: z.string().min(1).optional(),
      expectedVersion: z.number().int().min(1).optional(),
      nextStatus: KanbanCardStatusSchema.optional(),
      wipCap: z.number().int().min(1).max(1_000).optional(),
      force: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (deps.isPeer()) throw new Error('Peer callers cannot release Kanban leases.');
      if (p.force && !deps.isAdmin?.()) {
        throw new Error('Only owner/admin callers can force-release a Kanban lease.');
      }
      const board = deps.getBoard();
      const clampedWipCap = p.wipCap !== undefined && !deps.isAdmin?.()
        ? Math.min(p.wipCap, board.defaultWipCap)
        : p.wipCap;
      const result = board.releaseCard({ ...p, ...(clampedWipCap !== undefined ? { wipCap: clampedWipCap } : {}) });
      if (result.ok && shouldRedactExport()) {
        return { ...result, card: redactCardExport(result.card) };
      }
      return result;
    },
  });

  ctx.registerRpc({
    method: 'kanban.triage.ingest',
    riskClass: 'write',
    description: 'Screen and ingest an inbound forge PR or issue into the Kanban triage lane with fail-closed quarantine',
    inputSchema: z.object({
      projectId: z.string().trim().min(1).max(256),
      contractId: z.string().trim().min(1).max(256).nullable().optional(),
      forge: z.enum(['github', 'gitlab', 'forgejo', 'bitbucket', 'azure-devops', 'generic']),
      kind: z.enum(['pr', 'issue']),
      repo: z.string().trim().min(1).max(256),
      number: z.union([z.number().int().positive(), z.string().trim().min(1).max(64)]),
      title: z.string().min(1).max(2_048),
      body: z.string().max(65_536).optional(),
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
      if (deps.isPeer()) throw new Error('Peer callers cannot ingest forge triage items.');
      return triageInboundForgeItem(deps.getBoard(), p, {
        screenUntrustedContent: deps.screenUntrustedContent,
        judgmentPort: deps.judgmentPort?.(),
        exposure: deps.exposure,
        taintLedger: deps.taintLedger,
        declaredSecrets: deps.declaredSecrets,
      });
    },
  });
}
