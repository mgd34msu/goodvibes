/**
 * Drafts that came from Gmail and were sent or deleted here. Gmail is asked to delete them too, and again with the next
 * syncs while it doesn't. No sync brings them back in the meantime: one that was sent could be sent a second time.
 */
import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';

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

export interface GoneDraft {
  /** The id it had here. */
  readonly id: string;
  /** The account it was in last; it can have gone over to another one before it was sent. */
  readonly accountId: string;
  readonly messageId?: string | undefined;
}

const SHORTEST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 24 * 3600_000;

export class GoneDrafts {
  private readonly deletions = new Map<string, Promise<boolean>>();
  private readonly refusals = new Map<string, { readonly times: number; readonly askAt: number }>();

  constructor(
    private readonly db: Database,
    /** Deletes a draft in Gmail; fails when Gmail still has it. */
    private readonly deleteInGmail: (draft: GoneDraft) => Promise<void>,
  ) {}

  has(id: string): boolean {
    return this.db.query('SELECT 1 FROM mod_email_gone_drafts WHERE id = ?').get(id) !== null;
  }

  add({ id, accountId, messageId }: GoneDraft): void {
    this.db.query('INSERT OR REPLACE INTO mod_email_gone_drafts (id, account_id, message_id) VALUES (?, ?, ?)').run(id, accountId, messageId ?? null);
  }

  private inGmail(): GoneDraft[] {
    return this.db.query<{ id: string; accountId: string; messageId: string | null }, []>(
      'SELECT id, account_id AS accountId, message_id AS messageId FROM mod_email_gone_drafts WHERE is_in_gmail = 1',
    ).all().map(({ messageId, ...draft }) => ({ ...draft, ...(messageId ? { messageId } : {}) }));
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
      if (this.deletions.has(draft.id) || Date.now() < (this.refusals.get(draft.id)?.askAt ?? 0)) continue;
      this.deletions.set(draft.id, this.delete(draft).finally(() => this.deletions.delete(draft.id)));
    }
  }

  private async delete(draft: GoneDraft): Promise<boolean> {
    try {
      await this.deleteInGmail(draft);
      this.db.query('UPDATE mod_email_gone_drafts SET is_in_gmail = 0 WHERE id = ?').run(draft.id);
      this.refusals.delete(draft.id);
      return true;
    } catch {
      const times = (this.refusals.get(draft.id)?.times ?? 0) + 1;
      // The next sync tries it again, and later ones less and less often
      const pause = times === 1 ? 0 : Math.min(LONGEST_PAUSE_MS, SHORTEST_PAUSE_MS * 2 ** (times - 2));
      this.refusals.set(draft.id, { times, askAt: Date.now() + pause });
      return false;
    }
  }
}
