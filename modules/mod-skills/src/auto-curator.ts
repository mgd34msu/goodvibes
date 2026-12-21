import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { redactLocalText } from '@goodvibes/redaction';
import { MOD_SKILLS_MIGRATIONS } from './migrations.ts';

export type SkillProposalStatus = 'proposed' | 'promoted' | 'rejected';

export interface SkillProposalRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly status: SkillProposalStatus;
  readonly sourceSessionId: string;
  readonly sourceTurnId: string | null;
  readonly sourceExposed: boolean;
  readonly sourceTainted: boolean;
  readonly requiresOwnerReview: boolean;
  readonly promotedSkillId: string | null;
  readonly reviewedBy: string | null;
  readonly reviewReason: string | null;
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
  readonly review_reason: string | null;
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
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionTainted?: ((sessionId: string) => boolean) | undefined;
  readonly isNonOwnerCaller?: (() => boolean) | undefined;
  readonly now?: (() => number) | undefined;
}

export interface SkillPromoterTarget {
  upsertSkill(input: {
    readonly name: string;
    readonly description?: string | undefined;
    readonly body: string;
    readonly enabled?: boolean | undefined;
    readonly reviewState?: 'draft' | 'approved' | 'rejected' | undefined;
  }): { readonly id: string; readonly name: string; readonly reviewState: string; readonly enabled: boolean };
  setGovernance(
    id: string,
    patch: { readonly enabled?: boolean | undefined; readonly reviewState?: 'draft' | 'approved' | 'rejected' | undefined },
  ): unknown;
}

const MAX_PROPOSAL_BODY_CHARS = 32_768;
const MAX_PROPOSAL_NAME_CHARS = 96;
const MAX_PROPOSAL_DESC_CHARS = 240;
const MIN_CURATABLE_CONTENT_CHARS = 24;

/**
 * Extra defense-in-depth credential-literal patterns scrubbed in addition to `redactLocalText`.
 * Ensures no raw tokens, inline credential assignments, or env exports persist in `mod_skill_proposals`.
 */
const EXTRA_CREDENTIAL_SCRUB_PATTERNS: ReadonlyArray<{ readonly re: RegExp; readonly replacement: string }> = [
  {
    re: /\b(export\s+[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|PAT|CREDENTIAL)[A-Z0-9_]*\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s\r\n]+)/gi,
    replacement: '$1[REDACTED_SECRET]',
  },
  {
    re: /((?:token|secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|webhook[_-]?secret|client[_-]?secret|pat)\s*[:=]\s*)(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s,;'"\r\n]{4,})/gi,
    replacement: '$1[REDACTED_SECRET]',
  },
  {
    re: /(?<![A-Za-z0-9])(?:xox[baprs]|xapp)-[A-Za-z0-9-]{12,}(?![A-Za-z0-9-])/g,
    replacement: '[REDACTED_SLACK_TOKEN]',
  },
  {
    re: /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
    replacement: '[REDACTED_GITHUB_TOKEN]',
  },
  {
    re: /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    re: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: '$1[REDACTED_BEARER]',
  },
  {
    re: /\b(Basic\s+)[A-Za-z0-9+/]{8,}=*/gi,
    replacement: '$1[REDACTED_BASIC]',
  },
];

export function scrubSkillProposalText(rawText: string, extraSecrets?: readonly string[]): string {
  let scrubbed = redactLocalText(rawText, extraSecrets);
  for (const rule of EXTRA_CREDENTIAL_SCRUB_PATTERNS) {
    scrubbed = scrubbed.replace(rule.re, rule.replacement);
  }
  // Re-run redactLocalText to ensure zero residual literals after regex normalization
  scrubbed = redactLocalText(scrubbed, extraSecrets);
  return scrubbed;
}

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
    reviewReason: row.review_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function deriveProposalMetadata(
  scrubbedContent: string,
  turnId?: string,
  suggestedName?: string,
  suggestedDescription?: string,
): { readonly name: string; readonly description: string; readonly body: string } {
  const lines = scrubbedContent.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const headingLine = lines.find((l) => /^#{1,3}\s+\S/.test(l))?.replace(/^#{1,3}\s+/, '').trim();
  const rawName = (suggestedName?.trim() || headingLine || `curated-skill-${(turnId ?? randomUUID().slice(0, 8))}`)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_PROPOSAL_NAME_CHARS) || `curated-skill-${randomUUID().slice(0, 6)}`;

  const firstSummaryLine = lines.find((l) => !l.startsWith('#') && !l.startsWith('```')) ?? headingLine ?? 'Auto-curated skill proposal';
  const description = (suggestedDescription?.trim() || firstSummaryLine).slice(0, MAX_PROPOSAL_DESC_CHARS);
  const body = [
    `# ${rawName}`,
    '',
    '<!-- Auto-curated skill proposal; requires explicit owner review before activation. -->',
    '',
    scrubbedContent.trim(),
  ].join('\n').slice(0, MAX_PROPOSAL_BODY_CHARS);
  return { name: rawName, description, body };
}

export class SkillAutoCurator {
  private readonly memoryProposals = new Map<string, SkillProposalRecord>();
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
   * NEVER auto-activates into `mod_skills`, and unconditionally scrubs all secrets & credentials.
   */
  curateFromTurn(input: CurateFromTurnInput): SkillProposalRecord | null {
    const sessionId = input.sessionId.trim();
    if (!sessionId) return null;
    const rawContent = input.content.trim();
    if (rawContent.length < MIN_CURATABLE_CONTENT_CHARS) return null;

    const extraSecrets = this.options?.getExtraSecrets?.();
    const scrubbedContent = scrubSkillProposalText(rawContent, extraSecrets);
    const scrubbedSuggestedName = input.suggestedName
      ? scrubSkillProposalText(input.suggestedName, extraSecrets)
      : undefined;
    const scrubbedSuggestedDesc = input.suggestedDescription
      ? scrubSkillProposalText(input.suggestedDescription, extraSecrets)
      : undefined;

    const { name, description, body } = deriveProposalMetadata(
      scrubbedContent,
      input.turnId,
      scrubbedSuggestedName,
      scrubbedSuggestedDesc,
    );

    // Final invariant check: never persist unredacted local secrets
    const safeName = scrubSkillProposalText(name, extraSecrets).slice(0, MAX_PROPOSAL_NAME_CHARS) || 'curated-skill';
    const safeDesc = scrubSkillProposalText(description, extraSecrets).slice(0, MAX_PROPOSAL_DESC_CHARS);
    const safeBody = scrubSkillProposalText(body, extraSecrets).slice(0, MAX_PROPOSAL_BODY_CHARS);

    const nonOwner = Boolean(this.options?.isNonOwnerSession?.(sessionId));
    const sourceExposed = Boolean(input.exposed || this.options?.isSessionExposed?.(sessionId) || nonOwner);
    const sourceTainted = Boolean(input.tainted || this.options?.isSessionTainted?.(sessionId) || sourceExposed);
    const requiresOwnerReview = true;

    const idSeed = input.turnId ? `${sessionId}:${input.turnId}` : `${sessionId}:${randomUUID()}`;
    const id = `skprop_${createHash('sha256').update(idSeed).digest('hex').slice(0, 14)}`;
    const now = this.nowFn();

    const record: SkillProposalRecord = {
      id,
      name: safeName,
      description: safeDesc,
      body: safeBody,
      status: 'proposed',
      sourceSessionId: sessionId,
      sourceTurnId: input.turnId?.trim() || null,
      sourceExposed,
      sourceTainted,
      requiresOwnerReview,
      promotedSkillId: null,
      reviewedBy: null,
      reviewReason: null,
      createdAt: now,
      updatedAt: now,
    };

    if (this.db) {
      this.db.query(
        `INSERT OR IGNORE INTO mod_skill_proposals (
           id, name, description, body, status, source_session_id, source_turn_id,
           source_exposed, source_tainted, requires_owner_review,
           promoted_skill_id, reviewed_by, review_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'proposed', ?, ?, ?, ?, 1, NULL, NULL, NULL, ?, ?)`,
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
      );
      return this.getProposal(record.id) ?? record;
    }

    if (!this.memoryProposals.has(record.id)) {
      this.memoryProposals.set(record.id, record);
    }
    return this.memoryProposals.get(record.id) ?? record;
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

  listProposals(filter?: {
    readonly status?: SkillProposalStatus | undefined;
    readonly sessionId?: string | undefined;
    readonly limit?: number | undefined;
  }): SkillProposalRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(filter?.limit ?? 100)));
    if (this.db) {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter?.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter?.sessionId) {
        clauses.push('source_session_id = ?');
        params.push(filter.sessionId.trim());
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      params.push(limit);
      const rows = this.db.query<RawSkillProposalRow, Array<string | number>>(
        `SELECT * FROM mod_skill_proposals ${whereSql} ORDER BY created_at DESC LIMIT ?`,
      ).all(...params);
      return rows.map(rowToProposal);
    }
    return [...this.memoryProposals.values()]
      .filter((p) => (!filter?.status || p.status === filter.status) && (!filter?.sessionId || p.sourceSessionId === filter.sessionId.trim()))
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
  }

  promoteProposal(
    target: SkillPromoterTarget,
    input: {
      readonly proposalId: string;
      readonly name?: string | undefined;
      readonly description?: string | undefined;
      readonly approveAndEnable?: boolean | undefined;
      readonly acknowledgeExposed?: boolean | undefined;
      readonly reason?: string | undefined;
    },
  ): { readonly proposal: SkillProposalRecord; readonly skill: { readonly id: string; readonly name: string; readonly reviewState: string; readonly enabled: boolean } } {
    if (this.options?.isNonOwnerCaller?.()) {
      throw new Error('Refused skills.promoteProposal: only the local owner may promote auto-curated skill proposals.');
    }
    const extraSecrets = this.options?.getExtraSecrets?.();
    const wantApproved = Boolean(input.approveAndEnable);
    const now = this.nowFn();
    const safeReason = input.reason?.trim() ? scrubSkillProposalText(input.reason.trim(), extraSecrets).slice(0, 500) : null;

    if (this.db) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const existing = this.getProposal(input.proposalId);
        if (!existing) {
          throw new Error(`Skill proposal "${input.proposalId}" not found.`);
        }
        if (existing.status !== 'proposed') {
          throw new Error(`Skill proposal "${input.proposalId}" is already "${existing.status}" and cannot be promoted.`);
        }
        if ((existing.sourceExposed || existing.sourceTainted) && wantApproved && !input.acknowledgeExposed) {
          throw new Error(
            `Skill proposal "${input.proposalId}" originated from an exposed/tainted session; pass acknowledgeExposed: true to explicitly approve and enable.`,
          );
        }

        const finalName = scrubSkillProposalText((input.name ?? existing.name).trim(), extraSecrets).trim();
        if (!finalName) {
          throw new Error('Skill name cannot be empty or whitespace-only.');
        }
        const finalDesc = scrubSkillProposalText((input.description ?? existing.description).trim(), extraSecrets);
        const finalBody = scrubSkillProposalText(existing.body, extraSecrets);

        const cas = this.db.query(
          `UPDATE mod_skill_proposals
           SET name = ?, description = ?, status = 'promoted',
               reviewed_by = 'owner', review_reason = ?, updated_at = ?
           WHERE id = ? AND status = 'proposed'`,
        ).run(finalName, finalDesc, safeReason, now, existing.id);
        if (cas.changes !== 1) {
          throw new Error(`Skill proposal "${input.proposalId}" could not be claimed for promotion (already transitioned).`);
        }

        const createdSkill = target.upsertSkill({
          name: finalName,
          description: finalDesc,
          body: finalBody,
          enabled: wantApproved,
          reviewState: wantApproved ? 'approved' : 'draft',
        });

        this.db.query(
          'UPDATE mod_skill_proposals SET promoted_skill_id = ? WHERE id = ?',
        ).run(createdSkill.id, existing.id);

        this.db.exec('COMMIT');
        const proposal = this.getProposal(existing.id);
        if (!proposal) {
          throw new Error(`Skill proposal "${input.proposalId}" disappeared after promotion.`);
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

    const existing = this.getProposal(input.proposalId);
    if (!existing) {
      throw new Error(`Skill proposal "${input.proposalId}" not found.`);
    }
    if (existing.status !== 'proposed') {
      throw new Error(`Skill proposal "${input.proposalId}" is already "${existing.status}" and cannot be promoted.`);
    }
    if ((existing.sourceExposed || existing.sourceTainted) && wantApproved && !input.acknowledgeExposed) {
      throw new Error(
        `Skill proposal "${input.proposalId}" originated from an exposed/tainted session; pass acknowledgeExposed: true to explicitly approve and enable.`,
      );
    }

    const finalName = scrubSkillProposalText((input.name ?? existing.name).trim(), extraSecrets).trim();
    if (!finalName) {
      throw new Error('Skill name cannot be empty or whitespace-only.');
    }
    const finalDesc = scrubSkillProposalText((input.description ?? existing.description).trim(), extraSecrets);
    const finalBody = scrubSkillProposalText(existing.body, extraSecrets);

    const createdSkill = target.upsertSkill({
      name: finalName,
      description: finalDesc,
      body: finalBody,
      enabled: wantApproved,
      reviewState: wantApproved ? 'approved' : 'draft',
    });

    const updated: SkillProposalRecord = {
      ...existing,
      name: finalName,
      description: finalDesc,
      status: 'promoted',
      promotedSkillId: createdSkill.id,
      reviewedBy: 'owner',
      reviewReason: safeReason,
      updatedAt: now,
    };
    this.memoryProposals.set(existing.id, updated);
    return { proposal: updated, skill: createdSkill };
  }

  rejectProposal(input: { readonly proposalId: string; readonly reason?: string | undefined }): SkillProposalRecord {
    if (this.options?.isNonOwnerCaller?.()) {
      throw new Error('Refused skills.rejectProposal: only the local owner may reject auto-curated skill proposals.');
    }
    const existing = this.getProposal(input.proposalId);
    if (!existing) {
      throw new Error(`Skill proposal "${input.proposalId}" not found.`);
    }
    if (existing.status !== 'proposed') {
      throw new Error(`Skill proposal "${input.proposalId}" is already "${existing.status}".`);
    }
    const now = this.nowFn();
    const extraSecrets = this.options?.getExtraSecrets?.();
    const safeReason = input.reason?.trim() ? scrubSkillProposalText(input.reason.trim(), extraSecrets).slice(0, 500) : null;
    const updated: SkillProposalRecord = {
      ...existing,
      status: 'rejected',
      reviewedBy: 'owner',
      reviewReason: safeReason,
      updatedAt: now,
    };
    if (this.db) {
      const cas = this.db.query(
        `UPDATE mod_skill_proposals
         SET status = 'rejected', reviewed_by = 'owner', review_reason = ?, updated_at = ?
         WHERE id = ? AND status = 'proposed'`,
      ).run(safeReason, now, existing.id);
      if (cas.changes !== 1) {
        throw new Error(`Skill proposal "${input.proposalId}" was already transitioned.`);
      }
      return this.getProposal(existing.id) ?? updated;
    }
    this.memoryProposals.set(existing.id, updated);
    return updated;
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

  const unsubscribe = ctx.subscribeEvents?.((envelope: EventEnvelope) => {
    if (envelope.event.type !== 'turn.completed') return;
    const ev = envelope.event;
    const sessionId = ev.sessionId.trim();
    if (!sessionId || ev.content.trim().length < MIN_CURATABLE_CONTENT_CHARS) return;
    const extraSecrets = deps.options?.getExtraSecrets?.();
    const preScrubbed = scrubSkillProposalText(ev.content, extraSecrets).slice(0, MAX_PROPOSAL_BODY_CHARS);
    const nonOwner = Boolean(deps.options?.isNonOwnerSession?.(sessionId));
    const exposed = Boolean(deps.options?.isSessionExposed?.(sessionId) || nonOwner);
    const tainted = Boolean(deps.options?.isSessionTainted?.(sessionId) || exposed);
    const payload = {
      sessionId,
      turnId: ev.turnId,
      assistantMessageId: ev.assistantMessageId,
      content: preScrubbed,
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
  }, { domains: ['turn'] });

  ctx.registerRpc({
    method: 'skills.proposals.list',
    riskClass: 'admin',
    description: 'List auto-curated skill proposals awaiting explicit owner review',
    inputSchema: z.object({
      status: z.enum(['proposed', 'promoted', 'rejected']).optional(),
      sessionId: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }).optional(),
    handler: async (p) => {
      if (deps.options?.isNonOwnerCaller?.()) {
        throw new Error('Refused skills.proposals.list: owner access required.');
      }
      return { proposals: curator.listProposals(p) };
    },
  });

  ctx.registerRpc({
    method: 'skills.promoteProposal',
    riskClass: 'admin',
    description: 'Owner-only explicit promotion of an auto-curated skill proposal into the skill registry',
    inputSchema: z.object({
      proposalId: z.string().min(1),
      name: z.string().trim().min(1).max(MAX_PROPOSAL_NAME_CHARS).optional(),
      description: z.string().max(MAX_PROPOSAL_DESC_CHARS).optional(),
      approveAndEnable: z.boolean().optional(),
      acknowledgeExposed: z.boolean().optional(),
      reason: z.string().max(500).optional(),
    }),
    handler: async (p) => {
      const res = curator.promoteProposal(deps.getRegistry(), p);
      deps.onCatalogMutated?.('promoteProposal');
      return res;
    },
  });

  ctx.registerRpc({
    method: 'skills.rejectProposal',
    riskClass: 'admin',
    description: 'Owner-only rejection of an auto-curated skill proposal',
    inputSchema: z.object({
      proposalId: z.string().min(1),
      reason: z.string().max(500).optional(),
    }),
    handler: async (p) => ({ proposal: curator.rejectProposal(p) }),
  });

  return {
    curator,
    dispose: () => {
      unsubscribe?.();
    },
  };
}
