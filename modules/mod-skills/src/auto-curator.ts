import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { firstChars, shortTitle, type EventEnvelope, type ModuleContext } from '@goodvibes/contracts';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { hashOfText, isInstructions, linesOutsideCode } from './instructions.ts';
import { MOD_SKILLS_MIGRATIONS } from './migrations.ts';

export type SkillProposalStatus = 'proposed' | 'promoted' | 'rejected';

export interface SkillProposalRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Empty once it was taken or turned down. */
  readonly body: string;
  readonly status: SkillProposalStatus;
  readonly sourceSessionId: string;
  readonly sourceTurnId: string | null;
  readonly sourceExposed: boolean;
  readonly sourceTainted: boolean;
  readonly requiresOwnerReview: boolean;
  readonly promotedSkillId: string | null;
  readonly reviewedBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface RawSkillProposalRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly status: string;
  readonly source_session_id: string;
  readonly source_turn_id: string | null;
  readonly source_exposed: number;
  readonly source_tainted: number;
  readonly requires_owner_review: number;
  readonly promoted_skill_id: string | null;
  readonly reviewed_by: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

export interface CurateFromTurnInput {
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly content: string;
  readonly exposed?: boolean | undefined;
  readonly tainted?: boolean | undefined;
  readonly suggestedName?: string | undefined;
  readonly suggestedDescription?: string | undefined;
}

export interface SkillAutoCuratorOptions {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionTainted?: ((sessionId: string) => boolean) | undefined;
  /** All that the reply of a turn says. The user may have written into it, and then its end says only the last part. */
  readonly textOfReply?: ((sessionId: string, turnId: string) => string) | undefined;
  /** Whoever asks is neither at the computer itself nor on a device or sign-in with full rights. */
  readonly lacksFullRights?: (() => boolean) | undefined;
  readonly now?: (() => number) | undefined;
  /** A proposal came, or one was taken or turned down. */
  readonly onChanged?: (() => void) | undefined;
}

interface SkillProposalFilter {
  readonly status?: SkillProposalStatus | undefined;
  readonly sessionId?: string | undefined;
}

function filterSql(filter: SkillProposalFilter | undefined): { readonly where: string; readonly params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter?.status) {
    clauses.push('status = ?');
    params.push(filter.status);
  }
  if (filter?.sessionId) {
    clauses.push('source_session_id = ?');
    params.push(filter.sessionId.trim());
  }
  return { where: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

export interface SkillPromoterTarget {
  upsertSkill(input: {
    readonly name: string;
    readonly description?: string | undefined;
    readonly body: string;
    readonly enabled?: boolean | undefined;
    readonly reviewState?: 'draft' | 'approved' | 'rejected' | undefined;
    readonly isNew?: boolean | undefined;
  }): { readonly id: string; readonly name: string; readonly reviewState: string; readonly enabled: boolean };
  setGovernance(
    id: string,
    patch: { readonly enabled?: boolean | undefined; readonly reviewState?: 'draft' | 'approved' | 'rejected' | undefined },
  ): unknown;
}

const MAX_LISTED_AT_ONCE = 1_000;
const PROPOSAL_IS_GONE = 'This proposal is not there any more.';
const PROPOSAL_IS_SETTLED = 'This proposal was already taken or turned down.';
const NEEDS_FULL_RIGHTS = 'This device or sign-in does not have the full rights that proposals for skills need. See, take or turn them down on the computer GoodVibes runs on, or on a device that has them.';
const MAX_PROPOSAL_NAME_CHARS = 96;
const MAX_PROPOSAL_DESC_CHARS = 240;
const MIN_CURATABLE_CONTENT_CHARS = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rowToProposal(row: RawSkillProposalRow): SkillProposalRecord {
  const status: SkillProposalStatus =
    row.status === 'promoted' || row.status === 'rejected' ? row.status : 'proposed';
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    body: row.body,
    status,
    sourceSessionId: row.source_session_id,
    sourceTurnId: row.source_turn_id,
    sourceExposed: row.source_exposed === 1,
    sourceTainted: row.source_tainted === 1,
    requiresOwnerReview: row.requires_owner_review === 1,
    promotedSkillId: row.promoted_skill_id,
    reviewedBy: row.reviewed_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function deriveProposalMetadata(
  content: string,
  turnId?: string,
  suggestedName?: string,
  suggestedDescription?: string,
): { readonly name: string; readonly description: string; readonly body: string } {
  const lines = linesOutsideCode(content);
  const headingLine = lines.find((l) => /^#{1,3}\s+\S/.test(l))?.replace(/^#{1,3}\s+/, '').trim();
  const words = (suggestedName?.trim() || headingLine || `curated-skill-${(turnId ?? randomUUID().slice(0, 8))}`)
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-');
  const rawName = firstChars(words.replace(/^-/, ''), MAX_PROPOSAL_NAME_CHARS).replace(/-$/, '') || `curated-skill-${randomUUID().slice(0, 6)}`;

  const firstSummaryLine = lines.find((l) => !l.startsWith('#')) ?? headingLine ?? 'From a conversation';
  const description = shortTitle(suggestedDescription?.trim() || firstSummaryLine, MAX_PROPOSAL_DESC_CHARS);
  const text = content.trim();
  return { name: rawName, description, body: /^#{1,3}\s+\S/.test(text) ? text : `# ${rawName}\n\n${text}` };
}

export class SkillAutoCurator {
  private readonly memoryProposals = new Map<string, SkillProposalRecord>();
  /** The proposal by the hash of its text. */
  private readonly memoryTexts = new Map<string, string>();
  private readonly nowFn: () => number;

  constructor(
    private readonly db?: Database | undefined,
    private readonly options?: SkillAutoCuratorOptions | undefined,
  ) {
    this.nowFn = options?.now ?? (() => Date.now());
    if (this.db) {
      runSchemaMigrations(this.db, 'mod-skills', MOD_SKILLS_MIGRATIONS, {
        allowBaselineChecksumAdoption: true,
      });
    }
  }

  /**
   * Generate and persist a strictly quarantined `status = 'proposed'` draft from a completed turn.
   * NEVER auto-activates into `mod_skills`. Null for a text that is proposed already, or was taken or turned down.
   */
  curateFromTurn(input: CurateFromTurnInput): SkillProposalRecord | null {
    const sessionId = input.sessionId.trim();
    if (!sessionId) return null;
    const rawContent = input.content.trim();
    if (rawContent.length < MIN_CURATABLE_CONTENT_CHARS) return null;
    const textHash = hashOfText(rawContent);
    if (this.isKnown(textHash)) return null;

    const { name, description, body } = deriveProposalMetadata(
      rawContent,
      input.turnId,
      input.suggestedName,
      input.suggestedDescription,
    );

    const nonOwner = Boolean(this.options?.isNonOwnerSession?.(sessionId));
    const sourceExposed = Boolean(input.exposed || this.options?.isSessionExposed?.(sessionId) || nonOwner);
    const sourceTainted = Boolean(input.tainted || this.options?.isSessionTainted?.(sessionId) || sourceExposed);
    const requiresOwnerReview = true;

    const idSeed = input.turnId ? `${sessionId}:${input.turnId}` : `${sessionId}:${randomUUID()}`;
    const id = `skprop_${createHash('sha256').update(idSeed).digest('hex').slice(0, 14)}`;
    const now = this.nowFn();

    const record: SkillProposalRecord = {
      id,
      name,
      description,
      body,
      status: 'proposed',
      sourceSessionId: sessionId,
      sourceTurnId: input.turnId?.trim() || null,
      sourceExposed,
      sourceTainted,
      requiresOwnerReview,
      promotedSkillId: null,
      reviewedBy: null,
      createdAt: now,
      updatedAt: now,
    };

    if (this.db) {
      const { changes } = this.db.query(
        `INSERT OR IGNORE INTO mod_skill_proposals (
           id, name, description, body, status, source_session_id, source_turn_id,
           source_exposed, source_tainted, requires_owner_review,
           promoted_skill_id, reviewed_by, created_at, updated_at, text_hash
         ) VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?, 1, NULL, NULL, ?, ?, ?)`,
      ).run(
        record.id,
        record.name,
        record.description,
        record.body,
        record.sourceSessionId,
        record.sourceTurnId,
        record.sourceExposed ? 1 : 0,
        record.sourceTainted ? 1 : 0,
        record.createdAt,
        record.updatedAt,
        textHash,
      );
      if (changes > 0) this.options?.onChanged?.();
      return this.getProposal(record.id) ?? record;
    }

    if (!this.memoryProposals.has(record.id)) {
      this.memoryProposals.set(record.id, record);
      this.memoryTexts.set(textHash, record.id);
      this.options?.onChanged?.();
    }
    return this.memoryProposals.get(record.id) ?? record;
  }

  /** Whether the same text is proposed already, or was taken or turned down. */
  private isKnown(textHash: string): boolean {
    if (!this.db) return this.memoryTexts.has(textHash);
    return this.db.query(
      'SELECT 1 FROM mod_skill_proposals WHERE text_hash = ?1 UNION ALL SELECT 1 FROM mod_skill_settled_texts WHERE text_hash = ?1',
    ).get(textHash) !== null;
  }

  /** The chat was deleted, and what was proposed from it goes with it. What was taken or turned down isn't proposed again either way. */
  forgetChat(sessionId: string): void {
    if (this.db) {
      const { changes } = this.db.query('DELETE FROM mod_skill_proposals WHERE source_session_id = ?').run(sessionId);
      if (changes > 0) this.options?.onChanged?.();
      return;
    }
    const gone = this.inMemory({ sessionId });
    for (const { id, status } of gone) {
      this.memoryProposals.delete(id);
      if (status !== 'proposed') continue;
      for (const [hash, of] of this.memoryTexts) if (of === id) this.memoryTexts.delete(hash);
    }
    if (gone.length > 0) this.options?.onChanged?.();
  }

  /** The same for chats that were deleted while nobody listened. */
  forgetDeletedChats(): void {
    if (!this.db?.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deleted_sessions'").get()) return;
    this.db.exec(`
      DELETE FROM mod_skill_proposals
      WHERE source_session_id IN (SELECT id FROM deleted_sessions) AND source_session_id NOT IN (SELECT id FROM sessions)`);
  }

  /**
   * Auto-promotion is ALWAYS refused (and explicitly rejects exposed/tainted session proposals).
   * Proposals can only enter the active skill registry via explicit owner `promoteProposal(...)`.
   */
  tryAutoPromote(proposalId: string): {
    readonly promoted: false;
    readonly reason: 'NOT_FOUND' | 'EXPOSED_OR_TAINTED_REQUIRES_OWNER_REVIEW' | 'AUTO_PROMOTION_DISABLED';
  } {
    const prop = this.getProposal(proposalId);
    if (!prop) return { promoted: false, reason: 'NOT_FOUND' };
    if (prop.sourceExposed || prop.sourceTainted || prop.requiresOwnerReview) {
      return { promoted: false, reason: 'EXPOSED_OR_TAINTED_REQUIRES_OWNER_REVIEW' };
    }
    return { promoted: false, reason: 'AUTO_PROMOTION_DISABLED' };
  }

  getProposal(id: string): SkillProposalRecord | null {
    if (this.db) {
      const row = this.db.query<RawSkillProposalRow, [string]>(
        'SELECT * FROM mod_skill_proposals WHERE id = ?',
      ).get(id);
      return row ? rowToProposal(row) : null;
    }
    return this.memoryProposals.get(id) ?? null;
  }

  /** One that was neither taken nor turned down. */
  private openProposal(id: string): SkillProposalRecord {
    const proposal = this.getProposal(id);
    if (!proposal) throw new Error(PROPOSAL_IS_GONE);
    if (proposal.status !== 'proposed') throw new Error(PROPOSAL_IS_SETTLED);
    return proposal;
  }

  /** The newest first. */
  listProposals(filter?: SkillProposalFilter & {
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
  }): SkillProposalRecord[] {
    const limit = Math.max(1, Math.min(MAX_LISTED_AT_ONCE, Math.floor(filter?.limit ?? 100)));
    const offset = Math.max(0, Math.floor(filter?.offset ?? 0));
    if (this.db) {
      const { where, params } = filterSql(filter);
      const rows = this.db.query<RawSkillProposalRow, Array<string | number>>(
        `SELECT * FROM mod_skill_proposals ${where} ORDER BY created_at DESC, id ASC LIMIT ? OFFSET ?`,
      ).all(...params, limit, offset);
      return rows.map(rowToProposal);
    }
    return this.inMemory(filter)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(offset, offset + limit);
  }

  countProposals(filter?: SkillProposalFilter): number {
    if (!this.db) return this.inMemory(filter).length;
    const { where, params } = filterSql(filter);
    return this.db.query<{ readonly cnt: number }, string[]>(
      `SELECT COUNT(*) AS cnt FROM mod_skill_proposals ${where}`,
    ).get(...params)?.cnt ?? 0;
  }

  private inMemory(filter: SkillProposalFilter | undefined): SkillProposalRecord[] {
    return [...this.memoryProposals.values()]
      .filter((p) => (!filter?.status || p.status === filter.status) && (!filter?.sessionId || p.sourceSessionId === filter.sessionId.trim()));
  }

  promoteProposal(
    target: SkillPromoterTarget,
    input: {
      readonly proposalId: string;
      readonly name?: string | undefined;
      readonly description?: string | undefined;
      readonly approveAndEnable?: boolean | undefined;
    },
  ): { readonly proposal: SkillProposalRecord; readonly skill: { readonly id: string; readonly name: string; readonly reviewState: string; readonly enabled: boolean } } {
    if (this.options?.lacksFullRights?.()) throw new Error(NEEDS_FULL_RIGHTS);
    const wantApproved = Boolean(input.approveAndEnable);
    const now = this.nowFn();

    if (this.db) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const existing = this.openProposal(input.proposalId);

        const finalName = (input.name ?? existing.name).trim();
        if (!finalName) {
          throw new Error('Skill name cannot be empty or whitespace-only.');
        }
        const finalDesc = (input.description ?? existing.description).trim();
        const finalBody = existing.body;

        this.settle(this.db, { ...existing, name: finalName, description: finalDesc, status: 'promoted', updatedAt: now });

        const createdSkill = target.upsertSkill({
          name: finalName,
          description: finalDesc,
          body: finalBody,
          enabled: wantApproved,
          reviewState: wantApproved ? 'approved' : 'draft',
          isNew: true,
        });

        this.db.query(
          'UPDATE mod_skill_proposals SET promoted_skill_id = ? WHERE id = ?',
        ).run(createdSkill.id, existing.id);

        this.db.exec('COMMIT');
        const proposal = this.getProposal(existing.id);
        if (!proposal) {
          throw new Error(PROPOSAL_IS_GONE);
        }
        return { proposal, skill: createdSkill };
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if already rolled back
        }
        throw err;
      }
    }

    const existing = this.openProposal(input.proposalId);

    const finalName = (input.name ?? existing.name).trim();
    if (!finalName) {
      throw new Error('Skill name cannot be empty or whitespace-only.');
    }
    const finalDesc = (input.description ?? existing.description).trim();
    const finalBody = existing.body;

    const createdSkill = target.upsertSkill({
      name: finalName,
      description: finalDesc,
      body: finalBody,
      enabled: wantApproved,
      reviewState: wantApproved ? 'approved' : 'draft',
      isNew: true,
    });

    const updated: SkillProposalRecord = {
      ...existing,
      name: finalName,
      description: finalDesc,
      body: '',
      status: 'promoted',
      promotedSkillId: createdSkill.id,
      reviewedBy: 'owner',
      updatedAt: now,
    };
    this.memoryProposals.set(existing.id, updated);
    return { proposal: updated, skill: createdSkill };
  }

  rejectProposal(input: { readonly proposalId: string }): SkillProposalRecord {
    if (this.options?.lacksFullRights?.()) throw new Error(NEEDS_FULL_RIGHTS);
    const { db } = this;
    const existing = this.openProposal(input.proposalId);
    const updated: SkillProposalRecord = { ...existing, body: '', status: 'rejected', reviewedBy: 'owner', updatedAt: this.nowFn() };
    if (db) {
      db.transaction(() => { this.settle(db, updated); })();
      return this.getProposal(existing.id) ?? updated;
    }
    this.memoryProposals.set(existing.id, updated);
    return updated;
  }

  /** Writes what was decided about an open proposal. Its text goes, and the hash of it stays, so that it isn't proposed again. */
  private settle(db: Database, { id, name, description, status, updatedAt }: SkillProposalRecord): void {
    const { changes } = db.query(
      `UPDATE mod_skill_proposals
       SET name = ?, description = ?, body = '', status = ?, reviewed_by = 'owner', updated_at = ?
       WHERE id = ? AND status = 'proposed'`,
    ).run(name, description, status, updatedAt, id);
    if (changes !== 1) throw new Error(PROPOSAL_IS_SETTLED);
    db.query('INSERT OR IGNORE INTO mod_skill_settled_texts (text_hash) SELECT text_hash FROM mod_skill_proposals WHERE id = ?').run(id);
  }
}

export interface WireSkillAutoCuratorDeps {
  readonly db?: Database | undefined;
  readonly getRegistry: () => SkillPromoterTarget;
  readonly onCatalogMutated?: ((action: string) => void) | undefined;
  readonly options?: SkillAutoCuratorOptions | undefined;
}

export function wireSkillAutoCurator(
  ctx: ModuleContext,
  deps: WireSkillAutoCuratorDeps,
): { readonly curator: SkillAutoCurator; readonly dispose: () => void } {
  const curator = new SkillAutoCurator(deps.db, deps.options);

  ctx.registerOutboxHandler?.('skills.curate', async (payload) => {
    if (!isRecord(payload)) return;
    const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : '';
    const turnId = typeof payload['turnId'] === 'string' ? payload['turnId'].trim() : undefined;
    const content = typeof payload['content'] === 'string' ? payload['content'] : '';
    const exposed = payload['exposed'] === true;
    const tainted = payload['tainted'] === true;
    if (!sessionId || !content) return;
    curator.curateFromTurn({ sessionId, turnId, content, exposed, tainted });
  }, { replayClass: 'replay_safe' });

  curator.forgetDeletedChats();
  const unsubscribe = ctx.subscribeEvents?.((envelope: EventEnvelope) => {
    const ev = envelope.event;
    if (ev.type === 'session.deleted') curator.forgetChat(ev.sessionId);
    if (ev.type !== 'turn.completed') return;
    const sessionId = ev.sessionId.trim();
    const content = (sessionId && deps.options?.textOfReply?.(sessionId, ev.turnId)) || ev.content;
    if (!sessionId || content.trim().length < MIN_CURATABLE_CONTENT_CHARS || !isInstructions(content)) return;
    const nonOwner = Boolean(deps.options?.isNonOwnerSession?.(sessionId));
    const exposed = Boolean(deps.options?.isSessionExposed?.(sessionId) || nonOwner);
    const tainted = Boolean(deps.options?.isSessionTainted?.(sessionId) || exposed);
    const payload = {
      sessionId,
      turnId: ev.turnId,
      assistantMessageId: ev.assistantMessageId,
      content,
      exposed,
      tainted,
    };
    if (ctx.enqueueOutbox) {
      ctx.enqueueOutbox('skills.curate', payload, {
        sessionId,
        replayClass: 'replay_safe',
        idempotencyKey: `skills.curate:${sessionId}:${ev.turnId}`,
      });
    } else {
      curator.curateFromTurn(payload);
    }
  }, { domains: ['turn', 'session'] });

  ctx.registerRpc({
    method: 'skills.proposals.list',
    riskClass: 'admin',
    description: 'List the proposals for skills that were written down from conversations. Needs full rights',
    inputSchema: z.object({
      status: z.enum(['proposed', 'promoted', 'rejected']).optional(),
      sessionId: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(MAX_LISTED_AT_ONCE).optional(),
      offset: z.number().int().min(0).optional(),
    }).optional(),
    handler: async (p) => {
      if (deps.options?.lacksFullRights?.()) throw new Error(NEEDS_FULL_RIGHTS);
      return { proposals: curator.listProposals(p), total: curator.countProposals(p) };
    },
  });

  ctx.registerRpc({
    method: 'skills.promoteProposal',
    riskClass: 'admin',
    description: 'Take a proposal for a skill, which makes it a skill. Needs full rights',
    inputSchema: z.object({
      proposalId: z.string().min(1),
      name: z.string().trim().min(1).max(MAX_PROPOSAL_NAME_CHARS).optional(),
      description: z.string().max(MAX_PROPOSAL_DESC_CHARS).optional(),
      approveAndEnable: z.boolean().optional(),
    }),
    handler: async (p) => {
      const res = curator.promoteProposal(deps.getRegistry(), p);
      deps.options?.onChanged?.();
      deps.onCatalogMutated?.('promoteProposal');
      return res;
    },
  });

  ctx.registerRpc({
    method: 'skills.rejectProposal',
    riskClass: 'admin',
    description: 'Turn a proposal for a skill down. Needs full rights',
    inputSchema: z.object({ proposalId: z.string().min(1) }),
    handler: async (p) => {
      const proposal = curator.rejectProposal(p);
      deps.options?.onChanged?.();
      return { proposal };
    },
  });

  return {
    curator,
    dispose: () => {
      unsubscribe?.();
    },
  };
}
