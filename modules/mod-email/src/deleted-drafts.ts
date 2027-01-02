/**
 * Drafts that came from Gmail and were sent or deleted here. Gmail is asked to delete them too, and again with the next
 * syncs while it doesn't. No sync brings them back in the meantime: one that was sent could be sent a second time.
 */
import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { GrowingPauses } from './backoff.ts';

const GONE_DRAFTS_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_gone_drafts (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    message_id TEXT,
    is_in_gmail INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_email_gone_drafts_in_gmail ON mod_email_gone_drafts(id) WHERE is_in_gmail = 1;
`;

export const GONE_DRAFTS_MIGRATION: SchemaMigrationSpec = {
  version: 10,
  name: 'mod_email_v10_gone_drafts',
  checksumSource: GONE_DRAFTS_DDL,
  up(db: Database): void {
    runStatements(db, GONE_DRAFTS_DDL);
  },
};

/** A draft can go over to another account here. Its copy stays in Gmail, in the one it was fetched from. */
export const DRAFT_ORIGIN_MIGRATION: SchemaMigrationSpec = {
  version: 18,
  name: 'mod_email_v18_first_account_of_drafts',
  checksumSource: '-- additive-v18:mod_emails.came_from,mod_email_gone_drafts.came_from',
  up(db: Database): void {
    for (const table of ['mod_emails', 'mod_email_gone_drafts']) {
      const cols = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
      if (!cols.some((c) => c.name === 'came_from')) db.exec(`ALTER TABLE ${table} ADD COLUMN came_from TEXT`);
    }
  },
};

export interface GoneDraft {
  /** The id it had here. */
  readonly id: string;
  /** The account it was in last. */
  readonly accountId: string;
  /** The one it was fetched from, when it has gone over to another one since. Before 4.7.2 that was not written down. */
  readonly cameFrom?: string | undefined;
  readonly messageId?: string | undefined;
}

export class GoneDrafts {
  private readonly deletions = new Map<string, Promise<boolean>>();
  private readonly pauses = new GrowingPauses();

  constructor(
    private readonly db: Database,
    /** Deletes a draft in Gmail; fails when Gmail still has it. */
    private readonly deleteInGmail: (draft: GoneDraft) => Promise<void>,
  ) {}

  has(id: string): boolean {
    return this.db.query('SELECT 1 FROM mod_email_gone_drafts WHERE id = ?').get(id) !== null;
  }

  add({ id, accountId, cameFrom, messageId }: GoneDraft): void {
    this.db.query('INSERT OR REPLACE INTO mod_email_gone_drafts (id, account_id, came_from, message_id) VALUES (?, ?, ?, ?)')
      .run(id, accountId, cameFrom ?? null, messageId ?? null);
  }

  private inGmail(): GoneDraft[] {
    return this.db.query<{ id: string; accountId: string; cameFrom: string | null; messageId: string | null }, []>(
      'SELECT id, account_id AS accountId, came_from AS cameFrom, message_id AS messageId FROM mod_email_gone_drafts WHERE is_in_gmail = 1',
    ).all().map(({ cameFrom, messageId, ...draft }) => ({ ...draft, ...(cameFrom ? { cameFrom } : {}), ...(messageId ? { messageId } : {}) }));
  }

  /** Whether Gmail still has a draft that is gone here. While it is being asked to delete it, this waits for the answer. */
  async isStillInGmail(id: string): Promise<boolean> {
    const deletion = this.deletions.get(id);
    if (deletion) return !(await deletion);
    return this.inGmail().some((draft) => draft.id === id);
  }

  /** Asks Gmail to delete the drafts it still has. */
  deleteThem(): void {
    for (const draft of this.inGmail()) {
      if (this.deletions.has(draft.id) || !this.pauses.isDue(draft.id)) continue;
      this.deletions.set(draft.id, this.delete(draft).finally(() => this.deletions.delete(draft.id)));
    }
  }

  private async delete(draft: GoneDraft): Promise<boolean> {
    try {
      await this.deleteInGmail(draft);
      this.db.query('UPDATE mod_email_gone_drafts SET is_in_gmail = 0 WHERE id = ?').run(draft.id);
      this.pauses.done(draft.id);
      return true;
    } catch {
      this.pauses.failed(draft.id);
      return false;
    }
  }
}
