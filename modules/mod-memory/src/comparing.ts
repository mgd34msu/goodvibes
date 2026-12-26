import type { Database } from 'bun:sqlite';
import { isTooLongToRead, JudgmentError, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { decodeEmbeddingBlob } from '@goodvibes/tools-core';
import { consolidationSurvivorBattery, duplicateAlignmentBattery } from './batteries.ts';
import type { MemoryRecord } from './index.ts';

/** Memories this much alike are shown to the decision model. */
const ALIKE = 0.72;
/** A decision model that doesn't say how long its answer may take. */
const CALL_LIMIT_MS = 30_000;
/** How long the comparing goes on before others get their turn. */
const TURN_MS = 8;
const VECTORS_AT_ONCE = 200;

export const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

type MemoryScope = MemoryRecord['scope'];

/** What tells one text of a memory from the next. */
interface Version {
  readonly id: string;
  readonly revision: string;
}

/** Two memories that say the same. Without their texts, as there can be many of them. */
export interface SamePair {
  readonly item: Omit<MemoryRecord, 'content'>;
  readonly other: Omit<MemoryRecord, 'content'>;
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

const withoutText = ({ content: _, ...memory }: MemoryRecord): Omit<MemoryRecord, 'content'> => memory;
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
  const turn = async (): Promise<void> => {
    if (performance.now() - since <= TURN_MS) return;
    await nextTurn();
    since = performance.now();
  };
  let hasBegun = false;
  // Each run does at least one memory or pair. Otherwise a very long memory could take the time of every run.
  const isTimeUp = (): boolean => hasBegun && isOver();
  const inPlace = `
    FROM mod_memory_vectors v JOIN mod_memories m ON m.id = v.record_id AND m.revision = v.source_revision
    WHERE v.space_id = ? AND m.scope = ? AND COALESCE(m.scope_id, '') = ?`;
  for (const memories of places.values()) {
    const place = [spaceId, memories[0]!.scope, memories[0]!.scope_id ?? ''] as const;
    const { n: count, bytes } = db.query<{ n: number; bytes: number | null }, [string, string, string]>(`SELECT COUNT(*) AS n, MAX(LENGTH(v.embedding)) AS bytes ${inPlace}`).get(...place)!;
    const dims = (bytes ?? 0) / 4;
    const vectors: Version[] = [];
    /** All of them one after the other. Each has the length 1, so what two have in common is the sum of their products. */
    const numbers = new Float32Array(count * dims);
    /** A long memory has a vector for each of its pieces. */
    const pieces = new Map<string, number[]>();
    const next = db.query<Version & { at: number; embedding: Uint8Array }, [string, string, string, number, number]>(
      `SELECT v.rowid AS at, m.id, m.revision, v.embedding ${inPlace} AND v.rowid > ? ORDER BY v.rowid LIMIT ?`,
    );
    // What comes meanwhile waits for the next run.
    for (let at = 0; vectors.length < count;) {
      const rows = next.all(...place, at, Math.min(VECTORS_AT_ONCE, count - vectors.length));
      if (rows.length === 0) break;
      for (const { id, revision, embedding } of rows) {
        numbers.set(decodeEmbeddingBlob(embedding), vectors.length * dims);
        const there = pieces.get(id);
        if (there) there.push(vectors.length);
        else pieces.set(id, [vectors.length]);
        vectors.push({ id, revision });
      }
      at = rows.at(-1)!.at;
      await turn();
      if (signal?.aborted) return ended();
    }
    memory: for (const { id, revision } of memories) {
      const own = pieces.get(id) ?? [];
      if (vectors[own[0] ?? -1]?.revision !== revision) continue;
      /** Two memories are as much alike as those of their pieces that are the most alike. */
      const closest = new Map<string, { readonly row: number; readonly similarity: number }>();
      for (const piece of own) {
        if (signal?.aborted || isTimeUp()) return ended();
        await turn();
        for (let row = 0; row < vectors.length; row += 1) {
          let similarity = 0;
          for (let i = 0; i < dims; i += 1) similarity += numbers[piece * dims + i]! * numbers[row * dims + i]!;
          if (similarity < ALIKE) continue;
          const other = vectors[row]!.id;
          if (other !== id && similarity > (closest.get(other)?.similarity ?? 0)) closest.set(other, { row, similarity });
        }
      }
      let isWhole = true;
      for (const { row } of [...closest.values()].sort((a, b) => b.similarity - a.similarity)) {
        const { id: otherId, revision: otherRevision } = vectors[row]!;
        const key = pairKey(id, otherId);
        const pair = inOrder({ id, revision }, { id: otherId, revision: otherRevision });
        if (seen.has(key) || wasJudged.get(pair[0].id, pair[1].id, pair[0].revision, pair[1].revision)) continue;
        if (signal?.aborted || isTimeUp()) return ended();
        const item = read(id);
        const other = read(otherId);
        if (item?.revision !== revision) continue memory;
        // It has changed or is gone. Its new text waits for its own turn.
        if (other?.revision !== otherRevision) continue;
        try {
          const keep = await judge(port, item, other, signal);
          if (keep) same.push({ item: withoutText(item), other: withoutText(other), keep });
          judged.push(pair);
          seen.add(key);
        } catch (error) {
          if (signal?.aborted) return ended();
          problem = error instanceof Error ? error.message : String(error);
          // One pair the model can't read or answer about must not keep the others waiting.
          if (!isTooLongToRead(error) && !(error instanceof JudgmentError && error.kind === 'invalid-response')) return ended();
          isWhole = false;
        }
        hasBegun = true;
      }
      if (isWhole) done.push({ id, revision });
      hasBegun = true;
    }
  }
  return ended();
}
