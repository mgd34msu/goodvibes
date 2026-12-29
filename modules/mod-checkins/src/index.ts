import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { chatsOf, defineModule, type GoodVibesModule } from '@goodvibes/contracts';

export interface CheckinStoreOptions {
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

export interface CheckinRecord {
  readonly id: string;
  readonly mood?: string | undefined;
  readonly energy?: number | undefined;
  readonly note: string;
  readonly createdAt: number;
}

const MAX_CHECKIN_LIST_ROWS = 1_000;

interface CheckinRow {
  readonly id: string;
  readonly mood: string | null;
  readonly energy: number | null;
  readonly note: string;
  readonly created_at: number;
}

export class CheckinStore {
  /** Called when a check-in comes or goes. */
  onListChanged: (() => void) | undefined;
  /** Which chats may use the check-ins. */
  readonly chats: ReturnType<typeof chatsOf>;

  constructor(
    private readonly db: Database,
    options?: CheckinStoreOptions,
  ) {
    this.chats = chatsOf({ ...options, isKnownSession: options?.isKnownSession ?? ((id) => this.isKnownInDb(id)) }, 'your check-ins');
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

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  private isKnownInDb(sessionId: string): boolean {
    if (!this.hasSessionsTable()) return true;
    try {
      const row = this.db.query<{ status: string }, [string]>(
        'SELECT status FROM sessions WHERE id = ?',
      ).get(sessionId);
      return row !== null && row.status !== 'closed';
    } catch {
      return false;
    }
  }

  record(input: {
    readonly mood?: string | undefined;
    readonly energy?: number | undefined;
    readonly note: string;
    readonly sessionId?: string | undefined;
  }): CheckinRecord {
    this.chats.ofCall(input.sessionId);
    const note = input.note.trim();
    if (!note) throw new Error('Check-in note cannot be empty');
    if (input.energy !== undefined && (!Number.isInteger(input.energy) || input.energy < 1 || input.energy > 10)) {
      throw new Error('energy must be an integer between 1 and 10');
    }
    const id = `chk_${randomUUID().slice(0, 10)}`;
    const mood = input.mood?.trim() || undefined;
    const createdAt = Date.now();
    this.db.query('INSERT INTO mod_checkins (id, mood, energy, note, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, mood ?? null, input.energy ?? null, note, createdAt);
    this.onListChanged?.();
    return {
      id,
      ...(mood !== undefined ? { mood } : {}),
      ...(input.energy !== undefined ? { energy: input.energy } : {}),
      note,
      createdAt,
    };
  }

  /** One page of the check-ins, the newest first, and how many there are in all. */
  page(limit: number, offset = 0): { readonly checkins: readonly CheckinRecord[]; readonly total: number } {
    const total = this.db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_checkins').get()?.c ?? 0;
    // Sorted without the notes, which can be long
    const rows = this.db.query<CheckinRow, [number, number]>(
      `SELECT * FROM mod_checkins
       WHERE rowid IN (SELECT rowid FROM mod_checkins ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?)
       ORDER BY created_at DESC, rowid DESC`,
    ).all(limit, offset);
    return {
      checkins: rows.map((r) => ({
        id: r.id,
        ...(r.mood !== null ? { mood: r.mood } : {}),
        ...(r.energy !== null ? { energy: r.energy } : {}),
        note: r.note,
        createdAt: r.created_at,
      })),
      total,
    };
  }

  delete(id: string, sessionId?: string): boolean {
    this.chats.ofCall(sessionId);
    const isDeleted = this.db.query('DELETE FROM mod_checkins WHERE id = ?').run(id).changes > 0;
    if (isDeleted) this.onListChanged?.();
    return isDeleted;
  }
}

export function createCheckinsModule(
  db: Database,
  options?: CheckinStoreOptions,
): GoodVibesModule {
  let store: CheckinStore | null = null;
  let disposed = false;
  let generation = 0;
  const getStore = (): CheckinStore => {
    if (!store) store = new CheckinStore(db, options);
    return store;
  };
  return defineModule({
    manifest: {
      id: 'mod-checkins',
      name: 'Personal Check-Ins',
      version: '4.5.0',
      kind: 'tool-pack',
      description: 'Daily operator check-ins, energy tracking, and journal entries',
      capabilities: ['checkins.record', 'checkins.list', 'checkins.delete'],
    },
    setup(ctx) {
      const storageNs = ctx.getStorageNamespace?.();
      storageNs?.registerOwnedTables(['mod_checkins']);
      disposed = false;
      generation += 1;
      const gen = generation;
      const activeStore = getStore();
      activeStore.onListChanged = () => ctx.listChanged?.('checkins');
      const assertActive = (): CheckinStore => {
        if (disposed || gen !== generation || !store) {
          throw new Error('The check-ins were switched off meanwhile, or GoodVibes stopped.');
        }
        return activeStore;
      };
      const { chats } = activeStore;
      ctx.registerRpc({
        method: 'checkins.record',
        riskClass: 'admin',
        description: 'Record a personal check-in entry',
        inputSchema: z.object({
          mood: z.string().trim().min(1).optional(),
          energy: z.number().int().min(1).max(10).optional(),
          note: z.string().trim().min(1),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = chats.ofCall(p.sessionId);
          return assertActive().record({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'checkins.list',
        riskClass: 'admin',
        description: 'List check-ins, the newest first',
        inputSchema: z.object({
          limit: z.number().int().positive().max(MAX_CHECKIN_LIST_ROWS).optional(),
          offset: z.number().int().nonnegative().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          chats.ofCall(p?.sessionId);
          return assertActive().page(p?.limit ?? 50, p?.offset);
        },
      });
      ctx.registerRpc({
        method: 'checkins.delete',
        riskClass: 'admin',
        description: 'Delete a check-in entry',
        inputSchema: z.object({
          id: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = chats.ofCall(p.sessionId);
          return { deleted: assertActive().delete(p.id, sessionId) };
        },
      });
    },
    dispose() {
      disposed = true;
      generation += 1;
      store = null;
    },
  });
}
