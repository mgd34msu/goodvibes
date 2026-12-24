import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface CheckinExposurePort {
  isExposed(sessionId: string): boolean;
  hasAnyExposed(): boolean;
}

export interface CheckinStoreOptions {
  readonly exposure?: CheckinExposurePort | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}

export interface CheckinRecord {
  readonly id: string;
  readonly mood?: string | undefined;
  readonly energy?: number | undefined;
  readonly note: string;
  readonly createdAt: number;
}

const MAX_CHECKIN_MOOD_CHARS = 128;
const MAX_CHECKIN_NOTE_CHARS = 16_384;

export class CheckinStore {
  constructor(
    private readonly db: Database,
    private readonly options?: CheckinStoreOptions,
  ) {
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

  private extraSecrets(): readonly string[] | undefined {
    return this.options?.getExtraSecrets?.();
  }

  hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  hasSessionVerifier(): boolean {
    return this.options?.isKnownSession !== undefined || this.hasSessionsTable();
  }

  isVerifiedSession(sessionId: string): boolean {
    if (this.options?.isKnownSession) {
      return Boolean(this.options.isKnownSession(sessionId));
    }
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return false;
  }

  private assertNotExposed(sessionId?: string): void {
    const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
    if (sessionId !== undefined && !normalized) {
      throw new Error('sessionId cannot be empty or whitespace-only.');
    }
    const callerSessionId = this.options?.resolveCallerSessionId?.()?.trim() || undefined;
    if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
      throw new Error(`Refused check-in write: sessionId "${normalized}" does not match caller session "${callerSessionId}".`);
    }
    const effectiveSessionId = normalized ?? callerSessionId;
    if (effectiveSessionId) {
      if (
        this.options?.exposure?.isExposed(effectiveSessionId)
        || this.options?.isSessionExposed?.(effectiveSessionId)
        || this.options?.isNonOwnerSession?.(effectiveSessionId)
      ) {
        throw new Error(`Refused check-in write from externally exposed or non-owner session "${effectiveSessionId}" (prompt-injection protection).`);
      }
      if (this.options?.exposure?.hasAnyExposed() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused check-in write: unverified sessionId "${effectiveSessionId}" cannot bypass active untrusted exposure.`);
      }
      if (this.hasSessionVerifier() && !this.isVerifiedSession(effectiveSessionId)) {
        throw new Error(`Refused check-in write: unknown or closed sessionId "${effectiveSessionId}".`);
      }
      return;
    }
    if (this.options?.isNonOwnerSession?.('')) {
      throw new Error('Refused check-in write without sessionId: non-owner / fail-closed session policy active.');
    }
    if (this.options?.isSessionExposed?.('')) {
      throw new Error('Refused check-in write without sessionId: exposed session policy active.');
    }
    if (this.options?.exposure?.hasAnyExposed()) {
      throw new Error('Refused check-in write without sessionId while an active session has untrusted exposure — specify a clean sessionId or clear exposure first.');
    }
  }

  record(input: {
    readonly mood?: string | undefined;
    readonly energy?: number | undefined;
    readonly note: string;
    readonly sessionId?: string | undefined;
  }): CheckinRecord {
    this.assertNotExposed(input.sessionId);
    const trimmedNote = input.note.trim();
    if (!trimmedNote) throw new Error('Check-in note cannot be empty');
    if (trimmedNote.length > MAX_CHECKIN_NOTE_CHARS) {
      throw new Error(`Check-in note exceeds maximum length (${MAX_CHECKIN_NOTE_CHARS} chars)`);
    }
    const extra = this.extraSecrets();
    const note = redactLocalText(trimmedNote, extra);
    if (!note) throw new Error('Check-in note cannot be empty');
    if (input.energy !== undefined && (!Number.isInteger(input.energy) || input.energy < 1 || input.energy > 10)) {
      throw new Error('energy must be an integer between 1 and 10');
    }
    const id = `chk_${randomUUID().slice(0, 10)}`;
    const trimmedMood = input.mood?.trim();
    if (trimmedMood && trimmedMood.length > MAX_CHECKIN_MOOD_CHARS) {
      throw new Error(`Check-in mood exceeds maximum length (${MAX_CHECKIN_MOOD_CHARS} chars)`);
    }
    const mood = trimmedMood ? redactLocalText(trimmedMood, extra) : undefined;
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

  delete(id: string, sessionId?: string): boolean {
    this.assertNotExposed(sessionId);
    return this.db.query('DELETE FROM mod_checkins WHERE id = ?').run(id).changes > 0;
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
      version: '4.3.0',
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
      const assertActive = (): CheckinStore => {
        if (disposed || gen !== generation || !store) {
          throw new Error('Check-ins module disposed');
        }
        return activeStore;
      };
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
        if (sessionId !== undefined && !normalized) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId ?? '(unattributed)'}" cannot access private owner check-ins.`,
          );
        }
        const active = assertActive();
        if (effectiveSessionId && active.hasSessionVerifier() && !active.isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      ctx.registerRpc({
        method: 'checkins.record',
        riskClass: 'admin',
        description: 'Record a personal check-in entry',
        inputSchema: z.object({
          mood: z.string().trim().min(1).max(MAX_CHECKIN_MOOD_CHARS).optional(),
          energy: z.number().int().min(1).max(10).optional(),
          note: z.string().trim().min(1).max(MAX_CHECKIN_NOTE_CHARS),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('checkins.record', p.sessionId);
          return assertActive().record({ ...p, ...(sessionId !== undefined ? { sessionId } : {}) });
        },
      });
      ctx.registerRpc({
        method: 'checkins.list',
        riskClass: 'admin',
        description: 'List recent check-ins',
        inputSchema: z.object({
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          assertOwnerSession('checkins.list', p?.sessionId);
          return { checkins: assertActive().list(p?.limit ?? 50) };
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
          const sessionId = assertOwnerSession('checkins.delete', p.sessionId);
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
