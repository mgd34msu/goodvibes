import type { Database } from 'bun:sqlite';
import { isTooLongToRead, JudgmentError, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { decodeEmbeddingBlob, topKCosineSearch } from '@goodvibes/tools-core';
import { consolidationSurvivorBattery, duplicateAlignmentBattery } from './batteries.ts';
import type { MemoryRecord } from './index.ts';

/** Memories this much alike are shown to the decision model. */
const ALIKE = 0.72;
/** A decision model that doesn't say how long its answer may take. */
const CALL_LIMIT_MS = 30_000;
/** How long the comparing goes on before others get their turn. */
const TURN_MS = 8;

export const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type MemoryScope = MemoryRecord['scope'];

/** What tells one text of a memory from the next. */
interface Version {
  readonly id: string;
  readonly revision: string;
}

/** Two memories that say the same. */
export interface SamePair {
  readonly item: MemoryRecord;
  readonly other: MemoryRecord;
  readonly keep: 'keep_a' | 'keep_b' | 'merge';
}

export interface Comparison {
  readonly same: readonly SamePair[];
  /** Compared with all those like them. */
  readonly done: readonly Version[];
  /** Each pair the decision model has judged. */
  readonly judged: ReadonlyArray<readonly [Version, Version]>;
  /** Why the comparing ended early, in words for the user. */
  readonly problem?: string | undefined;
}

const inOrder = (a: Version, b: Version): readonly [Version, Version] => (a.id < b.id ? [a, b] : [b, a]);
export const pairKey = (a: string, b: string): string => [a, b].sort().join('::');

const WAITING = `
  FROM mod_memories m
  LEFT JOIN mod_memory_compared c ON c.record_id = m.id AND c.revision = m.revision AND c.space_id = ?
  WHERE c.record_id IS NULL AND (? IS NULL OR m.scope = ?)`;

/** How many memories are still to be compared by meaning. */
export function countWaiting(db: Database, spaceId: string, scope: MemoryScope | undefined): number {
  return db.query<{ n: number }, [string, string | null, string | null]>(`SELECT COUNT(*) AS n ${WAITING}`)
    .get(spaceId, scope ?? null, scope ?? null)!.n;
}

/** Remembers what was compared. Counts for the texts as they were, not for one that has changed in the meantime. */
export function keepComparison(db: Database, spaceId: string, { done, judged }: Comparison): void {
  db.query('DELETE FROM mod_memory_compared WHERE NOT EXISTS (SELECT 1 FROM mod_memories m WHERE m.id = record_id AND m.revision = mod_memory_compared.revision)').run();
  db.query(`
    DELETE FROM mod_memory_compared_pairs
    WHERE NOT EXISTS (SELECT 1 FROM mod_memories m WHERE m.id = first_id AND m.revision = first_revision)
      OR NOT EXISTS (SELECT 1 FROM mod_memories m WHERE m.id = second_id AND m.revision = second_revision)
  `).run();
  const pair = db.query('INSERT OR REPLACE INTO mod_memory_compared_pairs (first_id, second_id, first_revision, second_revision) VALUES (?, ?, ?, ?)');
  for (const [first, second] of judged) pair.run(first.id, second.id, first.revision, second.revision);
  const memory = db.query('INSERT OR REPLACE INTO mod_memory_compared (record_id, revision, space_id) SELECT id, revision, ? FROM mod_memories WHERE id = ? AND revision = ?');
  for (const { id, revision } of done) memory.run(spaceId, id, revision);
}

/** Whether two memories say the same, and which of them stays. `undefined` when they don't, or when both are to stay. */
async function judge(port: JudgmentPort, item: MemoryRecord, other: MemoryRecord, parentSignal: AbortSignal | undefined): Promise<SamePair['keep'] | undefined> {
  const text = (memory: MemoryRecord): string => `${memory.title}: ${memory.content}`;
  const about = (memory: MemoryRecord) => ({
    text: text(memory),
    updatedAt: memory.updatedAt,
    writtenBy: memory.writtenBy ?? 'owner',
    trustTier: !memory.writtenBy || memory.writtenBy === 'owner' ? 'owner' as const : 'untrusted' as const,
  });
  const alignment = await withCallLimit(port, CALL_LIMIT_MS, parentSignal, (signal) =>
    duplicateAlignmentBattery.run(port, { existing: text(item), candidate: text(other) }, { site: 'mod-memory.consolidate', signal }));
  const isSameFact = alignment.readings.same_fact.outcome === 'act' && alignment.readings.same_fact.verdict === 'yes';
  alignment.recordAction(isSameFact ? 'memory:consolidate:same-fact' : 'memory:consolidate:distinct');
  if (!isSameFact) return undefined;
  const survivor = await withCallLimit(port, CALL_LIMIT_MS, parentSignal, (signal) =>
    consolidationSurvivorBattery.run(port, { a: about(item), b: about(other) }, { site: 'mod-memory.consolidate', signal }));
  const { choice } = survivor.readings.survivor;
  survivor.recordAction(`memory:consolidate:survivor:${choice}`);
  return choice === 'keep_both' ? undefined : choice;
}

/**
 * Compares the memories that wait for it with all those like them in the same place, the newest first. `isOver` says when
 * to stop beginning with more; the rest waits for the next run. A pair that was judged once isn't judged again.
 */
export async function compareByMeaning({ db, spaceId, scope, port, read, known, isOver, signal }: {
  readonly db: Database;
  readonly spaceId: string;
  readonly scope: MemoryScope | undefined;
  readonly port: JudgmentPort;
  readonly read: (id: string) => MemoryRecord | undefined;
  /** Pairs that are for the user to decide already. */
  readonly known: ReadonlySet<string>;
  readonly isOver: () => boolean;
  readonly signal: AbortSignal | undefined;
}): Promise<Comparison> {
  const same: SamePair[] = [];
  const done: Version[] = [];
  const judged: (readonly [Version, Version])[] = [];
  const seen = new Set(known);
  const waiting = db.query<Version & { scope: MemoryScope; scope_id: string | null }, [string, string | null, string | null]>(
    `SELECT m.id, m.revision, m.scope, m.scope_id ${WAITING} ORDER BY m.updated_at DESC, m.rowid DESC`,
  ).all(spaceId, scope ?? null, scope ?? null);
  const places = new Map<string, typeof waiting>();
  for (const memory of waiting) {
    const place = JSON.stringify([memory.scope, memory.scope_id ?? '']);
    const there = places.get(place);
    if (there) there.push(memory);
    else places.set(place, [memory]);
  }
  const wasJudged = db.query<{ one: number }, [string, string, string, string]>(
    'SELECT 1 AS one FROM mod_memory_compared_pairs WHERE first_id = ? AND second_id = ? AND first_revision = ? AND second_revision = ?',
  );
  let problem: string | undefined;
  const ended = (): Comparison => ({ same, done, judged, problem });
  let since = performance.now();
  for (const memories of places.values()) {
    const vectors = db.query<Version & { embedding: Uint8Array }, [string, string, string]>(`
      SELECT m.id, m.revision, v.embedding
      FROM mod_memory_vectors v JOIN mod_memories m ON m.id = v.record_id AND m.revision = v.source_revision
      WHERE v.space_id = ? AND m.scope = ? AND COALESCE(m.scope_id, '') = ?
    `).all(spaceId, memories[0]!.scope, memories[0]!.scope_id ?? '');
    const at = new Map(vectors.map(({ id }, i) => [id, i]));
    const rows = vectors.map(({ embedding }, rowid) => ({ rowid, embedding }));
    memory: for (const { id, revision } of memories) {
      if (signal?.aborted || isOver()) return ended();
      if (performance.now() - since > TURN_MS) {
        await nextTurn();
        since = performance.now();
      }
      const own = vectors[at.get(id) ?? -1];
      if (own?.revision !== revision) continue;
      const alike = topKCosineSearch(Array.from(decodeEmbeddingBlob(own.embedding)), rows, rows.length)
        .filter(({ rowid, similarity }) => similarity >= ALIKE && vectors[rowid] !== own);
      let isWhole = true;
      for (const { rowid } of alike) {
        const { id: otherId, revision: otherRevision } = vectors[rowid]!;
        const key = pairKey(id, otherId);
        const pair = inOrder({ id, revision }, { id: otherId, revision: otherRevision });
        if (seen.has(key) || wasJudged.get(pair[0].id, pair[1].id, pair[0].revision, pair[1].revision)) continue;
        if (signal?.aborted || isOver()) return ended();
        const item = read(id);
        const other = read(otherId);
        if (item?.revision !== revision) continue memory;
        // It has changed or is gone. Its new text waits for its own turn.
        if (other?.revision !== otherRevision) continue;
        try {
          const keep = await judge(port, item, other, signal);
          if (keep) same.push({ item, other, keep });
          judged.push(pair);
          seen.add(key);
        } catch (error) {
          if (signal?.aborted) return ended();
          problem = error instanceof Error ? error.message : String(error);
          // One pair the model can't read or answer about must not keep the others waiting.
          if (!isTooLongToRead(error) && !(error instanceof JudgmentError && error.kind === 'invalid-response')) return ended();
          isWhole = false;
        }
        since = performance.now();
      }
      if (isWhole) done.push({ id, revision });
    }
  }
  return ended();
}
