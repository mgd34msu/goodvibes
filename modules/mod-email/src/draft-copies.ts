/**
 * The copies of drafts that were put from here into mailboxes on IMAP servers. A mailbox has one of each draft: once a new
 * one is there, the one before is deleted, and tried again with the next syncs while that fails. The copy of a draft that
 * was sent goes with the next sync, so that nobody sends it a second time from there.
 */
import type { Database } from 'bun:sqlite';
import { runStatements, type SchemaMigrationSpec } from '@goodvibes/kernel';
import { GrowingPauses } from './growing-pauses.ts';
import type { ImapMailbox } from './imap.ts';
import { withDrafts, type DraftsOnServer, type DraftThere, type MailNumber } from './imap-drafts.ts';

const DRAFT_COPIES_DDL = `
  CREATE TABLE IF NOT EXISTS mod_email_draft_copies (
    message_id TEXT PRIMARY KEY,
    draft_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    mailbox TEXT NOT NULL,
    written_at INTEGER NOT NULL,
    uid INTEGER,
    numbering INTEGER,
    is_own INTEGER NOT NULL,
    is_over INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_email_draft_copies_draft ON mod_email_draft_copies(draft_id);
`;

export const DRAFT_COPIES_MIGRATION: SchemaMigrationSpec = {
  version: 15,
  name: 'mod_email_v15_draft_copies',
  checksumSource: DRAFT_COPIES_DDL,
  up(db: Database): void {
    runStatements(db, DRAFT_COPIES_DDL);
  },
};

/** A copy that is being put into a mailbox, or was. */
export interface DraftCopy extends DraftThere {
  readonly draftId: string;
  readonly accountId: string;
  /** Whether it is in the account of the draft, and was not put into another one on purpose. */
  readonly isOwn: boolean;
}

export class DraftCopies {
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly pauses = new GrowingPauses();

  constructor(private readonly db: Database) {}

  /** What is done to the copies of one draft comes one after the other. */
  async inTurn<T>(draftId: string, work: () => Promise<T>): Promise<T> {
    const before = this.turns.get(draftId);
    const turn = before ? before.then(work, work) : work();
    this.turns.set(draftId, turn);
    try {
      return await turn;
    } finally {
      if (this.turns.get(draftId) === turn) this.turns.delete(draftId);
    }
  }

  /** It is noted before it is sent, so that it is found when nobody hears whether it arrived. */
  begin({ messageId, draftId, accountId, mailbox, writtenAt, isOwn }: DraftCopy): void {
    this.db.query('INSERT INTO mod_email_draft_copies (message_id, draft_id, account_id, mailbox, written_at, is_own) VALUES (?, ?, ?, ?, ?, ?)')
      .run(messageId, draftId, accountId, mailbox, writtenAt, isOwn ? 1 : 0);
  }

  /**
   * This one is in the mailbox now, and the earlier ones there are to be deleted. When the draft came over from another
   * account, so is its copy in that one. `names`: the ids that the account has and had here.
   */
  arrived({ messageId, draftId, isOwn, number }: DraftCopy, names: readonly string[]): void {
    this.db.transaction(() => {
      this.db.query('UPDATE mod_email_draft_copies SET uid = ?, numbering = ? WHERE message_id = ?').run(number?.uid ?? null, number?.numbering ?? null, messageId);
      this.db.query(
        `UPDATE mod_email_draft_copies SET is_over = 1
         WHERE draft_id = ? AND message_id <> ? AND (account_id IN (SELECT value FROM json_each(?)) OR (is_own = 1 AND ? = 1))`,
      ).run(draftId, messageId, JSON.stringify(names), isOwn ? 1 : 0);
    })();
  }

  private forget(messageId: string): void {
    this.db.query('DELETE FROM mod_email_draft_copies WHERE message_id = ?').run(messageId);
  }

  /** The copies of a draft in an account, the last one first. */
  private copiesOf(draftId: string, names: readonly string[], isOver: boolean): DraftCopy[] {
    return this.db.query<Omit<DraftCopy, 'isOwn' | 'number'> & { isOwn: number } & { [K in keyof MailNumber]: number | null }, [string, string, number]>(
      `SELECT message_id AS messageId, draft_id AS draftId, account_id AS accountId, mailbox, written_at AS writtenAt, uid, numbering, is_own AS isOwn
       FROM mod_email_draft_copies WHERE draft_id = ? AND account_id IN (SELECT value FROM json_each(?)) AND is_over = ? ORDER BY rowid DESC`,
    ).all(draftId, JSON.stringify(names), isOver ? 1 : 0)
      .map(({ uid, numbering, isOwn, ...copy }) => ({
        ...copy, isOwn: isOwn === 1, ...(uid !== null && numbering !== null ? { number: { uid, numbering } } : {}),
      }));
  }

  /** Drafts of which an account may have more copies than one, or one that is to be deleted. */
  unsettledIn(names: readonly string[]): readonly string[] {
    return this.db.query<{ id: string }, [string]>(
      `SELECT draft_id AS id FROM mod_email_draft_copies WHERE account_id IN (SELECT value FROM json_each(?))
       GROUP BY draft_id HAVING COUNT(*) > 1 OR MAX(is_over) = 1`,
    ).all(JSON.stringify(names)).map(({ id }) => id).filter((id) => this.pauses.isDue(id));
  }

  /** Deletes the copies of a draft in a mailbox except for the last one that arrived. Fails when one is still there. */
  async settle(drafts: DraftsOnServer, draftId: string, names: readonly string[]): Promise<void> {
    // There are several that can be the last one when a connection broke while one was on its way
    const last = this.copiesOf(draftId, names, false);
    for (const copy of last.length > 1 ? last : []) {
      if ((await drafts.find(copy)).length > 0) {
        this.arrived(copy, names);
        break;
      }
      this.forget(copy.messageId);
    }
    for (const copy of this.copiesOf(draftId, names, true)) {
      await drafts.remove(copy);
      this.forget(copy.messageId);
    }
    this.pauses.done(draftId);
  }

  /** The same over a connection of its own. False when it failed; it is due again later then. */
  async settleIn(mailbox: ImapMailbox, draftId: string, names: readonly string[]): Promise<boolean> {
    try {
      await this.inTurn(draftId, async () => {
        // A new copy can have been put there while this waited
        if (this.unsettledIn(names).includes(draftId)) await withDrafts(mailbox, (drafts) => this.settle(drafts, draftId, names));
      });
      return true;
    } catch {
      this.pauses.failed(draftId);
      return false;
    }
  }

  /** The draft was sent, and none of its copies is to stay in a mailbox. */
  allOver(draftId: string): void {
    this.db.query('UPDATE mod_email_draft_copies SET is_over = 1 WHERE draft_id = ?').run(draftId);
  }

  /**
   * The draft is gone here. One that was not sent leaves its last copy in the mailbox, also when another draft gets the
   * same id. A copy can still be on its way.
   */
  leave(draftId: string, isSent: boolean): void {
    void this.inTurn(draftId, async () => {
      if (isSent) this.allOver(draftId);
      else this.db.query('DELETE FROM mod_email_draft_copies WHERE draft_id = ? AND is_over = 0').run(draftId);
    }).catch(() => { /* A copy that is still listed does no harm */ });
  }
}
