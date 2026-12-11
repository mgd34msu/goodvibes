import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface CheckinRecord {
  readonly id: string;
  readonly mood?: string | undefined;
  readonly energy?: number | undefined;
  readonly note: string;
  readonly createdAt: number;
}

export class CheckinStore {
  constructor(private readonly db: Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_checkins (
        id TEXT PRIMARY KEY,
        mood TEXT,
        energy INTEGER,
        note TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  record(input: { readonly mood?: string | undefined; readonly energy?: number | undefined; readonly note: string }): CheckinRecord {
    const note = redactLocalText(input.note.trim());
    if (!note) throw new Error('Check-in note cannot be empty');
    if (input.energy !== undefined && (!Number.isInteger(input.energy) || input.energy < 1 || input.energy > 10)) {
      throw new Error('energy must be an integer between 1 and 10');
    }
    const id = `chk_${randomUUID().slice(0, 10)}`;
    const trimmedMood = input.mood?.trim();
    const mood = trimmedMood ? redactLocalText(trimmedMood) : undefined;
    const createdAt = Date.now();
    this.db.query('INSERT INTO mod_checkins (id, mood, energy, note, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, mood ?? null, input.energy ?? null, note, createdAt);
    return {
      id,
      ...(mood !== undefined ? { mood } : {}),
      ...(input.energy !== undefined ? { energy: input.energy } : {}),
      note,
      createdAt,
    };
  }

  list(limit = 50): CheckinRecord[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    return this.db.query<
      { id: string; mood: string | null; energy: number | null; note: string; created_at: number },
      [number]
    >('SELECT * FROM mod_checkins ORDER BY created_at DESC LIMIT ?').all(clamped).map((r) => ({
      id: r.id,
      ...(r.mood !== null ? { mood: r.mood } : {}),
      ...(r.energy !== null ? { energy: r.energy } : {}),
      note: r.note,
      createdAt: r.created_at,
    }));
  }

  delete(id: string): boolean {
    return this.db.query('DELETE FROM mod_checkins WHERE id = ?').run(id).changes > 0;
  }
}

export function createCheckinsModule(db: Database): GoodVibesModule {
  let store: CheckinStore | null = null;
  const getStore = (): CheckinStore => {
    if (!store) store = new CheckinStore(db);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-checkins',
      name: 'Personal Check-Ins',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Daily operator check-ins, energy tracking, and journal entries',
      capabilities: ['checkins.record', 'checkins.list', 'checkins.delete'],
    },
    setup(ctx) {
      getStore();
      ctx.registerRpc({
        method: 'checkins.record',
        riskClass: 'write',
        description: 'Record a personal check-in entry',
        inputSchema: z.object({
          mood: z.string().trim().min(1).optional(),
          energy: z.number().int().min(1).max(10).optional(),
          note: z.string().trim().min(1),
        }),
        handler: async (p) => getStore().record(p),
      });
      ctx.registerRpc({
        method: 'checkins.list',
        riskClass: 'read',
        description: 'List recent check-ins',
        inputSchema: z.object({ limit: z.number().int().positive().max(200).optional() }).optional(),
        handler: async (p) => ({ checkins: getStore().list(p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'checkins.delete',
        riskClass: 'write',
        description: 'Delete a check-in entry',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getStore().delete(p.id) }),
      });
    },
  });
}
