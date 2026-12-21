import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { redactExportText, type ExportRedactionContext } from '@goodvibes/redaction';

/**
 * Monotonic-Security CRDT Memory Replication.
 *
 * SECURITY & CONSISTENCY INVARIANTS:
 * - Opt-in `'global'` and `'project'` scopes ONLY — private `'session'` memories NEVER replicate
 *   and NEVER emit tombstones.
 * - Export passes every emitted string field through `redactExportText` and NEVER emits vectors.
 * - Ingest enforces `assertNoRawSecretInReplica` fail-closed on every field, rejects smuggled
 *   foreign vectors, preserves `written_by`/provenance (NEVER promoting untrusted/peer/agent
 *   memories to `'owner'`), resolves conflicts deterministically via LWW `(lamport_rev, origin_node_id)`
 *   with delete-beats-write at equal `lamport_rev`, and invalidates local vectors so the receiving
 *   node re-embeds with its own local `EmbeddingProvider`.
 */

export type ReplicableMemoryScope = 'global' | 'project';

export interface ReplicatedMemoryEntry {
  readonly id: string;
  readonly scope: ReplicableMemoryScope;
  readonly scopeId?: string | undefined;
  readonly title: string;
  readonly content: string;
  readonly tags: readonly string[];
  readonly cls: string;
  readonly confidence: number;
  readonly reviewState: string;
  readonly staleReason?: string | undefined;
  readonly provenance: readonly string[];
  readonly writtenBy?: string | undefined;
  readonly validFrom?: number | undefined;
  readonly validUntil?: number | undefined;
  readonly originNodeId: string;
  readonly lamportRev: number;
  readonly updatedAt: number;
}

export interface ReplicatedMemoryTombstone {
  readonly memoryId: string;
  readonly originNodeId: string;
  readonly lamportRev: number;
  readonly deletedAt: number;
}

export interface ExportReplicableMemoriesOptions {
  readonly scopes?: readonly ReplicableMemoryScope[] | undefined;
  readonly limit?: number | undefined;
  readonly redactionContext?: ExportRedactionContext | undefined;
  readonly defaultOriginNodeId?: string | undefined;
}

export interface MemoryReplicationExportBatch {
  readonly entries: readonly ReplicatedMemoryEntry[];
  readonly tombstones: readonly ReplicatedMemoryTombstone[];
  readonly maxLamportRev: number;
}

export interface IngestReplicatedMemoryOptions {
  /**
   * Optional allowlist of peer node IDs whose `'owner'` `written_by` claim is trusted.
   * When omitted or when `entry.originNodeId` is not listed, or whenever provenance carries
   * non-owner/untrusted markers, `'owner'` is downgraded to `peer:<originNodeId>`.
   */
  readonly trustedOwnerNodeIds?: ReadonlySet<string> | undefined;
  /**
   * Authenticated mesh peer node ID from the transport envelope. When provided, binds
   * origin authority and LWW tie-breaking strictly to this verified sender so peers cannot
   * spoof `'owner'` authorship or forge lexicographically high `originNodeId` values.
   */
  readonly authenticatedSenderId?: string | undefined;
  readonly vec0Available?: boolean | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
}

export interface IngestReplicatedTombstoneOptions {
  readonly authenticatedSenderId?: string | undefined;
  readonly vec0Available?: boolean | undefined;
}

export interface MemoryReplicationIngestResult {
  readonly applied: boolean;
  readonly needsReembed: boolean;
  readonly memoryId: string;
  readonly reason?: string | undefined;
}

const LAMPORT_META_KEY = 'replication_lamport_clock';
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const FORBIDDEN_VECTOR_KEYS: ReadonlySet<string> = new Set([
  'embedding',
  'embeddings',
  'vector',
  'vectors',
  'embeddingBlob',
]);

const VALID_MEMORY_CLASSES: ReadonlySet<string> = new Set([
  'preference',
  'fact',
  'procedure',
  'project',
  'decision',
  'constraint',
  'incident',
]);

const VALID_REVIEW_STATES: ReadonlySet<string> = new Set([
  'fresh',
  'reviewed',
  'stale',
  'contradicted',
]);

const RAW_SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  /\bsk-(?:live|test|proj|ant-api03)-[A-Za-z0-9_-]{12,}\b/,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-[A-Za-z0-9]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bxapp-[0-9]+-[A-Za-z0-9-]+-[0-9]+-[A-Za-z0-9]+\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/,
  /\b(?:https?|wss?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|imaps?):\/\/[^/\s:@]+:[^/\s@]+@/i,
  /\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\bgv(?:dev|rc|cont|peer)_[A-Za-z0-9_-]{6,}\b/,
  /\bgvj1-[A-Za-z0-9-]{6,}\b/i,
  /\bgv_[A-Za-z0-9_-]{6,}\b/,
];

const UNTRUSTED_PROVENANCE_PREFIX_RE =
  /^(?:agent|peer|untrusted|channel|web|email|mcp|tool|external|webhook|ci|browser|replicated):/i;

function isValidOriginNodeId(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  return (
    trimmed.length > 0
    && trimmed.length <= 128
    && raw === trimmed
    && trimmed !== '*'
    && !trimmed.includes('@')
    && !PROTOTYPE_KEYS.has(trimmed.toLowerCase())
  );
}

/**
 * Fail-closed raw-secret assertion for replicated memory payloads (matching `mod-cluster`'s
 * `assertNoRawSecretInReplica` invariant).
 */
export function assertNoRawSecretInReplica(
  path: string,
  value: unknown,
  extraSecrets?: readonly string[],
): void {
  const visit = (currentPath: string, node: unknown, depth: number): void => {
    if (depth > 16) {
      throw new Error(`Replicated memory "${currentPath}" exceeds max nesting depth`);
    }
    if (typeof node === 'string') {
      for (const pattern of RAW_SECRET_PATTERNS) {
        if (pattern.test(node)) {
          throw new Error(`Raw credential literal refused in replicated memory "${currentPath}"`);
        }
      }
      if (extraSecrets) {
        for (const secret of extraSecrets) {
          if (secret.length >= 6 && node.includes(secret)) {
            throw new Error(`Vault secret literal refused in replicated memory "${currentPath}"`);
          }
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(`${currentPath}[${i}]`, node[i], depth + 1);
      }
      return;
    }
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      for (const k of Object.getOwnPropertyNames(rec)) {
        if (PROTOTYPE_KEYS.has(k.trim().toLowerCase())) {
          throw new Error(`Prototype pollution key "${k}" refused in replicated memory "${currentPath}"`);
        }
        visit(`${currentPath}.${k}`, rec[k], depth + 1);
      }
    }
  };
  visit(path, value, 0);
}

function computeContentRevision(title: string, content: string, tags: readonly string[]): string {
  return createHash('sha256')
    .update(`${title}\0${content}\0${tags.join(',')}`)
    .digest('hex')
    .slice(0, 16);
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function currentLamportRev(db: Database): number {
  const metaRow = db
    .query<{ value: string }, [string]>('SELECT value FROM mod_memory_meta WHERE key = ?')
    .get(LAMPORT_META_KEY);
  const metaVal = metaRow ? Number(metaRow.value) : 0;
  const memMax = db.query<{ m: number | null }, []>('SELECT MAX(lamport_rev) AS m FROM mod_memories').get()?.m ?? 0;
  const tombMax = db
    .query<{ m: number | null }, []>('SELECT MAX(lamport_rev) AS m FROM mod_memory_tombstones')
    .get()?.m ?? 0;
  return Math.max(
    Number.isSafeInteger(metaVal) && metaVal >= 0 ? metaVal : 0,
    Number.isSafeInteger(memMax) && memMax >= 0 ? memMax : 0,
    Number.isSafeInteger(tombMax) && tombMax >= 0 ? tombMax : 0,
  );
}

export function nextMemoryLamportRev(db: Database): number {
  const next = currentLamportRev(db) + 1;
  db.query(`
    INSERT INTO mod_memory_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(LAMPORT_META_KEY, String(next));
  return next;
}

export function advanceMemoryLamportRev(db: Database, incomingRev: number): number {
  const current = currentLamportRev(db);
  const next = Math.max(current, Math.max(0, Math.floor(incomingRev)));
  db.query(`
    INSERT INTO mod_memory_meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(LAMPORT_META_KEY, String(next));
  return next;
}

export function recordMemoryTombstone(
  db: Database,
  memoryId: string,
  originNodeId: string,
  now = Date.now(),
): number {
  const rev = nextMemoryLamportRev(db);
  db.query(`
    INSERT INTO mod_memory_tombstones (memory_id, origin_node_id, lamport_rev, deleted_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(memory_id) DO UPDATE SET
      origin_node_id = excluded.origin_node_id,
      lamport_rev = excluded.lamport_rev,
      deleted_at = excluded.deleted_at
  `).run(memoryId, originNodeId, rev, now);
  return rev;
}

/**
 * Resolve the effective `written_by` and `provenance` for an incoming replicated memory.
 *
 * SECURITY INVARIANT:
 * - Untrusted, agent, tool, peer, or empty `written_by` is NEVER promoted to `'owner'`.
 * - An `'owner'` claim is ONLY accepted if the origin node is explicitly trusted via
 *   `trustedOwnerNodeIds` AND the entry's provenance contains zero untrusted/non-owner markers.
 */
function resolveReplicatedProvenance(
  entry: ReplicatedMemoryEntry,
  trustedOwnerNodeIds?: ReadonlySet<string>,
  authenticatedSenderId?: string,
): { readonly writtenBy: string; readonly provenance: readonly string[] } {
  const effectiveOriginNodeId = authenticatedSenderId ?? entry.originNodeId;
  const cleanedProvenance = [...new Set(
    entry.provenance
      .map((p) => p.trim().slice(0, 256))
      .filter((p) => p.length > 0),
  )];
  const replicatedMarker = `replicated:${effectiveOriginNodeId}`;
  if (!cleanedProvenance.includes(replicatedMarker)) {
    cleanedProvenance.push(replicatedMarker);
  }
  const boundedProvenance = cleanedProvenance.slice(0, 32);

  const rawWrittenBy = entry.writtenBy?.trim() ?? '';
  const hasUntrustedProvenance = entry.provenance.some((p) => UNTRUSTED_PROVENANCE_PREFIX_RE.test(p.trim()));

  if (!rawWrittenBy) {
    return {
      writtenBy: `peer:${effectiveOriginNodeId}`,
      provenance: boundedProvenance,
    };
  }

  if (rawWrittenBy.toLowerCase() === 'owner') {
    const originTrusted = authenticatedSenderId !== undefined
      ? authenticatedSenderId === entry.originNodeId && Boolean(trustedOwnerNodeIds?.has(authenticatedSenderId))
      : Boolean(trustedOwnerNodeIds?.has(entry.originNodeId));
    if (!originTrusted || hasUntrustedProvenance) {
      return {
        writtenBy: `peer:${effectiveOriginNodeId}`,
        provenance: boundedProvenance,
      };
    }
    return {
      writtenBy: 'owner',
      provenance: boundedProvenance,
    };
  }

  // Preserve non-owner `written_by` (e.g. 'agent', 'peer', 'tool', 'channel', etc.) verbatim!
  return {
    writtenBy: rawWrittenBy.slice(0, 128),
    provenance: boundedProvenance,
  };
}

interface RawReplicableMemoryRow {
  readonly id: string;
  readonly scope: string;
  readonly scope_id: string | null;
  readonly title: string;
  readonly content: string;
  readonly tags_json: string;
  readonly cls: string;
  readonly confidence: number;
  readonly review_state: string;
  readonly stale_reason: string | null;
  readonly provenance_json: string;
  readonly written_by: string | null;
  readonly valid_from: number | null;
  readonly valid_until: number | null;
  readonly origin_node_id: string | null;
  readonly lamport_rev: number;
  readonly updated_at: number;
}

/**
 * Export strictly opt-in `'global'` / `'project'` memories and CRDT tombstones newer than
 * `sinceLamportRev`. Private `'session'` memories are NEVER exported. All emitted text fields
 * pass through `redactExportText` and zero foreign vectors are ever included.
 */
export function exportReplicableMemories(
  db: Database,
  sinceLamportRev = 0,
  options?: ExportReplicableMemoriesOptions,
): MemoryReplicationExportBatch {
  const safeSince = Number.isSafeInteger(sinceLamportRev) && sinceLamportRev >= 0 ? sinceLamportRev : 0;
  const requestedScopes = options?.scopes ?? ['global', 'project'];
  const allowedScopes: ReplicableMemoryScope[] = [];
  for (const s of requestedScopes) {
    if (s !== 'global' && s !== 'project') {
      throw new Error(`Memory scope "${String(s)}" is forbidden from cluster replication`);
    }
    if (!allowedScopes.includes(s)) allowedScopes.push(s);
  }
  if (allowedScopes.length === 0) {
    return { entries: [], tombstones: [], maxLamportRev: safeSince };
  }

  const limit = Math.max(1, Math.min(2_000, Math.floor(options?.limit ?? 500)));
  const redactionCtx = options?.redactionContext ?? {};
  const defaultOrigin = options?.defaultOriginNodeId?.trim() || 'local';
  const scopePlaceholders = allowedScopes.map(() => '?').join(', ');

  const rawRows = db
    .query<RawReplicableMemoryRow, (string | number)[]>(`
      SELECT
        id, scope, scope_id, title, content, tags_json, cls, confidence,
        review_state, stale_reason, provenance_json, written_by,
        valid_from, valid_until, origin_node_id, lamport_rev, updated_at
      FROM mod_memories
      WHERE scope IN (${scopePlaceholders})
        AND lamport_rev > ?
      ORDER BY lamport_rev ASC, id ASC
      LIMIT ?
    `)
    .all(...allowedScopes, safeSince, limit + 1);

  const entriesTruncated = rawRows.length > limit;
  let rows = entriesTruncated ? rawRows.slice(0, limit) : rawRows;

  const rawTombRows = db
    .query<
      { memory_id: string; origin_node_id: string; lamport_rev: number; deleted_at: number },
      [number, number]
    >(`
      SELECT memory_id, origin_node_id, lamport_rev, deleted_at
      FROM mod_memory_tombstones
      WHERE lamport_rev > ?
      ORDER BY lamport_rev ASC, memory_id ASC
      LIMIT ?
    `)
    .all(safeSince, limit + 1);

  const tombstonesTruncated = rawTombRows.length > limit;
  let tombRows = tombstonesTruncated ? rawTombRows.slice(0, limit) : rawTombRows;

  let entriesMaxRev = safeSince;
  for (const row of rows) {
    const rev = Number.isSafeInteger(row.lamport_rev) && row.lamport_rev >= 0 ? row.lamport_rev : 0;
    if (rev > entriesMaxRev) entriesMaxRev = rev;
  }
  let tombstonesMaxRev = safeSince;
  for (const t of tombRows) {
    const rev = Number.isSafeInteger(t.lamport_rev) && t.lamport_rev >= 0 ? t.lamport_rev : 0;
    if (rev > tombstonesMaxRev) tombstonesMaxRev = rev;
  }

  let watermarkCap: number | undefined;
  if (entriesTruncated && tombstonesTruncated) {
    watermarkCap = Math.min(entriesMaxRev, tombstonesMaxRev);
  } else if (entriesTruncated) {
    watermarkCap = entriesMaxRev;
  } else if (tombstonesTruncated) {
    watermarkCap = tombstonesMaxRev;
  }

  // Never split a lamport_rev tie-group across a single-scalar `lamport_rev > ?` page boundary.
  // If unemitted rows share `watermarkCap`, defer the boundary tie-group when earlier revisions
  // exist on this page; otherwise emit the full tie-group at `watermarkCap` atomically.
  if (watermarkCap !== undefined) {
    const entriesHasTieAtCap = entriesTruncated && rawRows[limit]?.lamport_rev === watermarkCap;
    const tombstonesHasTieAtCap = tombstonesTruncated && rawTombRows[limit]?.lamport_rev === watermarkCap;
    if (entriesHasTieAtCap || tombstonesHasTieAtCap) {
      const hasEarlierRevision =
        rows.some((r) => r.lamport_rev < watermarkCap!)
        || tombRows.some((t) => t.lamport_rev < watermarkCap!);
      if (hasEarlierRevision) {
        watermarkCap -= 1;
      } else {
        if (entriesHasTieAtCap) {
          rows = db
            .query<RawReplicableMemoryRow, (string | number)[]>(`
              SELECT
                id, scope, scope_id, title, content, tags_json, cls, confidence,
                review_state, stale_reason, provenance_json, written_by,
                valid_from, valid_until, origin_node_id, lamport_rev, updated_at
              FROM mod_memories
              WHERE scope IN (${scopePlaceholders})
                AND lamport_rev = ?
              ORDER BY lamport_rev ASC, id ASC
            `)
            .all(...allowedScopes, watermarkCap);
        }
        if (tombstonesHasTieAtCap) {
          tombRows = db
            .query<
              { memory_id: string; origin_node_id: string; lamport_rev: number; deleted_at: number },
              [number]
            >(`
              SELECT memory_id, origin_node_id, lamport_rev, deleted_at
              FROM mod_memory_tombstones
              WHERE lamport_rev = ?
              ORDER BY lamport_rev ASC, memory_id ASC
            `)
            .all(watermarkCap);
        }
      }
    }
  }

  let maxLamportRev = safeSince;
  const entries: ReplicatedMemoryEntry[] = [];
  for (const row of rows) {
    if (row.scope !== 'global' && row.scope !== 'project') continue;
    const rev = Number.isSafeInteger(row.lamport_rev) && row.lamport_rev >= 0 ? row.lamport_rev : 0;
    if (watermarkCap !== undefined && rev > watermarkCap) continue;
    if (rev > maxLamportRev) maxLamportRev = rev;

    const redactedTitle = redactExportText(row.title, redactionCtx).trim();
    const redactedContent = redactExportText(row.content, redactionCtx).trim();
    if (!redactedTitle || !redactedContent) continue;

    const tags = parseJsonStringArray(row.tags_json)
      .map((t) => redactExportText(t, redactionCtx).trim().toLowerCase())
      .filter(Boolean);
    const provenance = parseJsonStringArray(row.provenance_json)
      .map((p) => redactExportText(p, redactionCtx).trim())
      .filter(Boolean);
    const scopeId = row.scope_id ? redactExportText(row.scope_id, redactionCtx).trim() || undefined : undefined;
    const staleReason = row.stale_reason
      ? redactExportText(row.stale_reason, redactionCtx).trim() || undefined
      : undefined;
    const writtenBy = row.written_by
      ? redactExportText(row.written_by, redactionCtx).trim() || undefined
      : undefined;

    entries.push({
      id: row.id,
      scope: row.scope,
      ...(scopeId !== undefined ? { scopeId } : {}),
      title: redactedTitle,
      content: redactedContent,
      tags,
      cls: row.cls || 'fact',
      confidence: Number.isFinite(row.confidence) ? Math.max(0, Math.min(100, Math.round(row.confidence))) : 80,
      reviewState: row.review_state || 'fresh',
      ...(staleReason !== undefined ? { staleReason } : {}),
      provenance,
      ...(writtenBy !== undefined ? { writtenBy } : {}),
      ...(row.valid_from !== null && Number.isFinite(row.valid_from) ? { validFrom: row.valid_from } : {}),
      ...(row.valid_until !== null && Number.isFinite(row.valid_until) ? { validUntil: row.valid_until } : {}),
      originNodeId: row.origin_node_id && isValidOriginNodeId(row.origin_node_id) ? row.origin_node_id : defaultOrigin,
      lamportRev: rev,
      updatedAt: Number.isFinite(row.updated_at) ? row.updated_at : 0,
    });
  }

  const tombstones: ReplicatedMemoryTombstone[] = [];
  for (const t of tombRows) {
    if (watermarkCap !== undefined && t.lamport_rev > watermarkCap) continue;
    if (t.lamport_rev > maxLamportRev) maxLamportRev = t.lamport_rev;
    tombstones.push({
      memoryId: t.memory_id,
      originNodeId: t.origin_node_id,
      lamportRev: t.lamport_rev,
      deletedAt: t.deleted_at,
    });
  }

  return { entries, tombstones, maxLamportRev };
}

/**
 * Ingest a replicated memory entry using LWW `(lamport_rev, origin_node_id)` conflict resolution.
 * Enforces `assertNoRawSecretInReplica`, refuses private `'session'` scope and smuggled vectors,
 * preserves `written_by`/provenance (never promoting non-owner memory to `'owner'`), and clears
 * any stale vector row so the receiving node re-embeds locally.
 */
export function ingestReplicatedMemory(
  db: Database,
  entry: ReplicatedMemoryEntry,
  options?: IngestReplicatedMemoryOptions,
): MemoryReplicationIngestResult {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('Malformed replicated memory entry');
  }
  for (const key of Object.getOwnPropertyNames(entry)) {
    if (FORBIDDEN_VECTOR_KEYS.has(key)) {
      throw new Error(`Foreign embedding field "${key}" refused in replicated memory "${String(entry.id)}"`);
    }
    if (PROTOTYPE_KEYS.has(key.toLowerCase())) {
      throw new Error(`Prototype pollution key "${key}" refused in replicated memory`);
    }
  }

  const id = typeof entry.id === 'string' ? entry.id.trim().slice(0, 128) : '';
  if (!id) {
    throw new Error('Replicated memory id cannot be empty');
  }
  if (entry.scope !== 'global' && entry.scope !== 'project') {
    throw new Error(`Refusing non-replicable memory scope "${String(entry.scope)}" for "${id}"`);
  }
  if (!isValidOriginNodeId(entry.originNodeId)) {
    throw new Error(`Invalid originNodeId for replicated memory "${id}"`);
  }
  if (options?.authenticatedSenderId !== undefined && !isValidOriginNodeId(options.authenticatedSenderId)) {
    throw new Error(`Invalid authenticatedSenderId for replicated memory "${id}"`);
  }
  const effectiveOriginNodeId = options?.authenticatedSenderId ?? entry.originNodeId;
  if (!Number.isSafeInteger(entry.lamportRev) || entry.lamportRev < 0) {
    throw new Error(`Invalid lamportRev ${String(entry.lamportRev)} for replicated memory "${id}"`);
  }

  // Enforce raw-secret rejection fail-closed across every text field.
  assertNoRawSecretInReplica(`memory.${id}.title`, entry.title, options?.extraSecrets);
  assertNoRawSecretInReplica(`memory.${id}.content`, entry.content, options?.extraSecrets);
  assertNoRawSecretInReplica(`memory.${id}.tags`, entry.tags, options?.extraSecrets);
  assertNoRawSecretInReplica(`memory.${id}.provenance`, entry.provenance, options?.extraSecrets);
  if (entry.scopeId !== undefined) assertNoRawSecretInReplica(`memory.${id}.scopeId`, entry.scopeId, options?.extraSecrets);
  if (entry.staleReason !== undefined) assertNoRawSecretInReplica(`memory.${id}.staleReason`, entry.staleReason, options?.extraSecrets);
  if (entry.writtenBy !== undefined) assertNoRawSecretInReplica(`memory.${id}.writtenBy`, entry.writtenBy, options?.extraSecrets);

  const safeTitle = entry.title.trim().slice(0, 512);
  const safeContent = entry.content.trim().slice(0, 32_768);
  if (!safeTitle || !safeContent) {
    throw new Error(`Replicated memory "${id}" title and content cannot be empty`);
  }

  const tags = [...new Set(
    entry.tags
      .map((t) => t.trim().slice(0, 64).toLowerCase())
      .filter(Boolean),
  )].slice(0, 32);
  const cls = VALID_MEMORY_CLASSES.has(entry.cls) ? entry.cls : 'fact';
  const reviewState = VALID_REVIEW_STATES.has(entry.reviewState) ? entry.reviewState : 'fresh';
  const confidence = Number.isFinite(entry.confidence)
    ? Math.max(0, Math.min(100, Math.round(entry.confidence)))
    : 80;
  const { writtenBy, provenance } = resolveReplicatedProvenance(
    entry,
    options?.trustedOwnerNodeIds,
    options?.authenticatedSenderId,
  );
  const revision = computeContentRevision(safeTitle, safeContent, tags);
  const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now();

  const tx = db.transaction((): MemoryReplicationIngestResult => {
    // 1. Check tombstone: at equal lamport_rev, delete strictly beats write!
    const tomb = db
      .query<{ origin_node_id: string; lamport_rev: number }, [string]>(
        'SELECT origin_node_id, lamport_rev FROM mod_memory_tombstones WHERE memory_id = ?',
      )
      .get(id);
    if (tomb && tomb.lamport_rev >= entry.lamportRev) {
      advanceMemoryLamportRev(db, entry.lamportRev);
      return { applied: false, needsReembed: false, memoryId: id, reason: 'superseded-by-tombstone' };
    }

    // 2. Check existing record LWW by (lamport_rev, origin_node_id)
    const existing = db
      .query<{ origin_node_id: string | null; lamport_rev: number; scope: string }, [string]>(
        'SELECT origin_node_id, lamport_rev, scope FROM mod_memories WHERE id = ?',
      )
      .get(id);
    if (existing) {
      if (existing.scope === 'session') {
        // Never allow remote replication to overwrite a local private session-scoped memory!
        return { applied: false, needsReembed: false, memoryId: id, reason: 'local-session-memory-protected' };
      }
      const existingOrigin = existing.origin_node_id ?? '';
      const incomingWins =
        entry.lamportRev > existing.lamport_rev
        || (entry.lamportRev === existing.lamport_rev && effectiveOriginNodeId > existingOrigin);
      if (!incomingWins) {
        advanceMemoryLamportRev(db, entry.lamportRev);
        return { applied: false, needsReembed: false, memoryId: id, reason: 'stale-lamport-rev' };
      }
    }

    if (tomb && entry.lamportRev > tomb.lamport_rev) {
      db.query('DELETE FROM mod_memory_tombstones WHERE memory_id = ?').run(id);
    }

    db.query(`
      INSERT INTO mod_memories (
        id, scope, scope_id, title, content, tags_json,
        cls, confidence, review_state, stale_reason, provenance_json, written_by,
        valid_from, valid_until, revision, origin_node_id, lamport_rev, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        scope_id = excluded.scope_id,
        title = excluded.title,
        content = excluded.content,
        tags_json = excluded.tags_json,
        cls = excluded.cls,
        confidence = excluded.confidence,
        review_state = excluded.review_state,
        stale_reason = excluded.stale_reason,
        provenance_json = excluded.provenance_json,
        written_by = excluded.written_by,
        valid_from = excluded.valid_from,
        valid_until = excluded.valid_until,
        revision = excluded.revision,
        origin_node_id = excluded.origin_node_id,
        lamport_rev = excluded.lamport_rev,
        updated_at = excluded.updated_at
    `).run(
      id,
      entry.scope,
      entry.scopeId?.trim().slice(0, 256) ?? null,
      safeTitle,
      safeContent,
      JSON.stringify(tags),
      cls,
      confidence,
      reviewState,
      entry.staleReason?.trim().slice(0, 512) ?? null,
      JSON.stringify(provenance),
      writtenBy,
      entry.validFrom !== undefined && Number.isFinite(entry.validFrom) ? Math.floor(entry.validFrom) : null,
      entry.validUntil !== undefined && Number.isFinite(entry.validUntil) ? Math.floor(entry.validUntil) : null,
      revision,
      effectiveOriginNodeId,
      entry.lamportRev,
      updatedAt,
    );

    // Invalidate local vector entry so this node re-embeds locally instead of trusting foreign vectors.
    db.query('DELETE FROM mod_memory_vectors WHERE record_id = ?').run(id);
    advanceMemoryLamportRev(db, entry.lamportRev);
    return { applied: true, needsReembed: true, memoryId: id };
  });

  const result = tx();
  if (result.applied && options?.vec0Available) {
    try {
      db.query('DELETE FROM mod_memory_vec0 WHERE record_id = ?').run(id);
    } catch {
      // ignore vec0 cleanup failure
    }
  }
  return result;
}

/**
 * Ingest a CRDT delete tombstone. At equal `lamport_rev`, deletion strictly beats writes.
 */
export function ingestReplicatedTombstone(
  db: Database,
  tombstone: ReplicatedMemoryTombstone,
  options?: IngestReplicatedTombstoneOptions,
): MemoryReplicationIngestResult {
  const memoryId = typeof tombstone.memoryId === 'string' ? tombstone.memoryId.trim().slice(0, 128) : '';
  if (!memoryId) {
    throw new Error('Replicated memory tombstone memoryId cannot be empty');
  }
  if (!isValidOriginNodeId(tombstone.originNodeId)) {
    throw new Error(`Invalid originNodeId for replicated tombstone "${memoryId}"`);
  }
  if (options?.authenticatedSenderId !== undefined && !isValidOriginNodeId(options.authenticatedSenderId)) {
    throw new Error(`Invalid authenticatedSenderId for replicated tombstone "${memoryId}"`);
  }
  const effectiveOriginNodeId = options?.authenticatedSenderId ?? tombstone.originNodeId;
  if (!Number.isSafeInteger(tombstone.lamportRev) || tombstone.lamportRev < 0) {
    throw new Error(`Invalid lamportRev ${String(tombstone.lamportRev)} for tombstone "${memoryId}"`);
  }

  const tx = db.transaction((): MemoryReplicationIngestResult => {
    const existingTomb = db
      .query<{ origin_node_id: string; lamport_rev: number }, [string]>(
        'SELECT origin_node_id, lamport_rev FROM mod_memory_tombstones WHERE memory_id = ?',
      )
      .get(memoryId);
    if (existingTomb) {
      const incomingWins =
        tombstone.lamportRev > existingTomb.lamport_rev
        || (tombstone.lamportRev === existingTomb.lamport_rev && effectiveOriginNodeId > existingTomb.origin_node_id);
      if (!incomingWins) {
        advanceMemoryLamportRev(db, tombstone.lamportRev);
        return { applied: false, needsReembed: false, memoryId, reason: 'stale-tombstone' };
      }
    }

    const existingMem = db
      .query<{ scope: string; lamport_rev: number }, [string]>(
        'SELECT scope, lamport_rev FROM mod_memories WHERE id = ?',
      )
      .get(memoryId);
    if (existingMem) {
      if (existingMem.scope === 'session') {
        return { applied: false, needsReembed: false, memoryId, reason: 'local-session-memory-protected' };
      }
      if (existingMem.lamport_rev > tombstone.lamportRev) {
        advanceMemoryLamportRev(db, tombstone.lamportRev);
        return { applied: false, needsReembed: false, memoryId, reason: 'superseded-by-newer-write' };
      }
      db.query('DELETE FROM mod_memory_vectors WHERE record_id = ?').run(memoryId);
      db.query('DELETE FROM mod_memories WHERE id = ?').run(memoryId);
    }

    db.query(`
      INSERT INTO mod_memory_tombstones (memory_id, origin_node_id, lamport_rev, deleted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET
        origin_node_id = excluded.origin_node_id,
        lamport_rev = excluded.lamport_rev,
        deleted_at = excluded.deleted_at
    `).run(
      memoryId,
      effectiveOriginNodeId,
      tombstone.lamportRev,
      Number.isFinite(tombstone.deletedAt) ? tombstone.deletedAt : Date.now(),
    );
    advanceMemoryLamportRev(db, tombstone.lamportRev);
    return { applied: true, needsReembed: false, memoryId };
  });

  const result = tx();
  if (result.applied && options?.vec0Available) {
    try {
      db.query('DELETE FROM mod_memory_vec0 WHERE record_id = ?').run(memoryId);
    } catch {
      // ignore vec0 cleanup failure
    }
  }
  return result;
}
