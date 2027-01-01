/**
 * The mails of an account that was removed stay here. When its mailbox is connected again, they belong to the new
 * account, so that none is stored a second time and their files can be opened.
 */
import type { Database } from 'bun:sqlite';
import type { EmailAccountProvider } from './accounts.ts';
import { bareSubject, LOCAL_THREAD, localThread, whatMailSays } from './reply-threading.ts';
import { readWhole, type StoredText } from './large-mail-text.ts';
import { dropWalks, takeOverWalks } from './mailbox-backfill.ts';

export interface Mailbox {
  readonly provider: EmailAccountProvider;
  readonly emailAddress: string;
  readonly imapHost?: string | null | undefined;
}

function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  return (a?.trim().toLowerCase() || null) === (b?.trim().toLowerCase() || null);
}

export function isSameMailbox(a: Mailbox, b: Mailbox): boolean {
  return a.provider === b.provider && sameText(a.emailAddress, b.emailAddress) && sameText(a.imapHost, b.imapHost);
}

interface FormerAccount {
  readonly id: string;
  /** Nothing is known of accounts that were removed in 4.4.0 or before. */
  readonly provider: EmailAccountProvider | null;
  readonly emailAddress: string | null;
  readonly imapHost: string | null;
}

/** Those whose mailbox is not connected. */
function unconnected(db: Database): readonly FormerAccount[] {
  return db.query<FormerAccount, []>(
    `SELECT id, provider, email_address AS emailAddress, imap_host AS imapHost FROM mod_email_former_accounts WHERE account_id IS NULL`,
  ).all();
}

function isSame({ provider, emailAddress, imapHost }: FormerAccount, account: Mailbox): boolean {
  return provider !== null && emailAddress !== null && isSameMailbox(account, { provider, emailAddress, imapHost });
}

export interface OtherNames {
  /** The accounts the mailbox of this one was connected as before. */
  readonly earlier: readonly string[];
  /** Those that can turn out to be the same mailbox by the mails that came from them. */
  readonly possible: readonly string[];
}

export function otherNames(db: Database, account: Mailbox & { readonly id: string }): OtherNames {
  return {
    earlier: db.query<{ id: string }, [string]>('SELECT id FROM mod_email_former_accounts WHERE account_id = ?').all(account.id).map((r) => r.id),
    possible: unconnected(db)
      .filter((former) => former.provider === null
        || (former.provider === account.provider && (account.provider !== 'imap-smtp' || sameText(former.emailAddress, account.emailAddress))))
      .map((former) => former.id),
  };
}

/** Give the mails of a former account to the one its mailbox is connected as now. */
export function takeOverMails(db: Database, former: string, now: string): void {
  db.transaction(() => {
    // Conversations that were made up here carry the account in their number.
    const threads = new Map<string, string>();
    for (const mail of db.query<{ id: string; thread: string; inReplyTo: string | null; subject: string }, [string]>(
      `SELECT id, thread_id AS thread, in_reply_to AS inReplyTo, subject FROM mod_emails
       WHERE account_id = ? AND substr(thread_id, 1, ${LOCAL_THREAD.length}) = '${LOCAL_THREAD}'`,
    ).iterate(former)) {
      const inCommon = [mail.inReplyTo, bareSubject(mail.subject), mail.id].find((key) => key && localThread(former, key) === mail.thread);
      if (inCommon) threads.set(mail.thread, localThread(now, inCommon));
    }
    const moveThread = db.query('UPDATE mod_emails SET thread_id = ? WHERE thread_id = ? AND account_id = ?');
    for (const [from, to] of threads) moveThread.run(to, from, former);

    const twins = db.query<{ id: string; twin: string; triage: string | null }, [string, string]>(
      `SELECT f.id, n.id AS twin, f.triage_status AS triage
       FROM mod_emails f JOIN mod_emails n ON n.message_id = f.message_id AND n.subject = f.subject
       WHERE f.account_id = ? AND n.account_id = ? AND f.id LIKE 'ext\\_%' ESCAPE '\\' AND n.id LIKE 'ext\\_%' ESCAPE '\\'`,
    ).all(former, now);
    const drop = (id: string): void => {
      db.query('DELETE FROM mod_email_attachments WHERE email_id = ?').run(id);
      db.query('DELETE FROM mod_emails WHERE id = ?').run(id);
    };
    for (const { id, twin, triage } of twins) {
      if (triage === 'matched') {
        db.query("UPDATE mod_emails SET triage_status = 'matched' WHERE id = ?").run(twin);
        db.query('UPDATE mod_email_expectations SET matched_email_id = ? WHERE matched_email_id = ?').run(twin, id);
      }
      drop(id);
    }
    // Gmail gives a mail that was sent from here a Message-ID of its own, so its copy there is known by what it says.
    const matched = new Set<string>();
    const said = new Map<string, string>();
    const saidIn = (id: string): string => {
      // All columns: this also runs in a migration before the one that adds `text_rest`
      const mail = db.query<StoredText & { readonly to_addr: string }, [string]>('SELECT * FROM mod_emails WHERE id = ?').get(id)!;
      return whatMailSays(mail.to_addr, readWhole(db, mail));
    };
    const says = (id: string): string => said.get(id) ?? said.set(id, saidIn(id)).get(id)!;
    for (const sent of db.query<{ id: string; twin: string }, [string, string]>(
      `SELECT f.id, n.id AS twin
       FROM mod_emails f JOIN mod_emails n ON n.subject = f.subject
       WHERE f.account_id = ? AND n.account_id = ? AND f.folder = 'sent' AND n.folder = 'sent' AND f.id LIKE 'sent\\_%' ESCAPE '\\' AND n.id LIKE 'ext\\_%' ESCAPE '\\'
       ORDER BY abs(f.received_at - n.received_at)`,
    ).all(former, now)) {
      if (matched.has(sent.id) || matched.has(sent.twin) || says(sent.id) !== says(sent.twin)) continue;
      db.query('UPDATE mod_emails SET thread_id = (SELECT thread_id FROM mod_emails WHERE id = ?) WHERE id = ?').run(sent.id, sent.twin);
      drop(sent.id);
      matched.add(sent.id).add(sent.twin);
    }
    db.query('UPDATE mod_emails SET account_id = ? WHERE account_id = ?').run(now, former);
    db.query('UPDATE mod_email_former_accounts SET account_id = ? WHERE id = ? OR account_id = ?').run(now, former, former);
    takeOverWalks(db, former, now);
  })();
}

/** An account was connected: it gets the mails of the former ones that were the same mailbox. */
export function connectFormer(db: Database, account: Mailbox & { readonly id: string }): void {
  // The id was in use before, for this mailbox or another one
  const before = unconnected(db).find(({ id }) => id === account.id);
  if (before) {
    db.query('DELETE FROM mod_email_former_accounts WHERE id = ?').run(account.id);
    if (!isSame(before, account)) dropWalks(db, account.id);
  }
  for (const former of unconnected(db)) if (isSame(former, account)) takeOverMails(db, former.id, account.id);
}

/** An account is removed. When its mailbox is connected a second time, as `other`, its mails go there. */
export function keepFormer(db: Database, account: Mailbox & { readonly id: string }, other: string | undefined): void {
  const { provider, emailAddress, imapHost } = account;
  db.query('UPDATE mod_email_former_accounts SET provider = ?, email_address = ?, imap_host = ?, account_id = NULL WHERE account_id = ?')
    .run(provider, emailAddress, imapHost ?? null, account.id);
  db.query('INSERT OR REPLACE INTO mod_email_former_accounts (id, provider, email_address, imap_host) VALUES (?, ?, ?, ?)')
    .run(account.id, provider, emailAddress, imapHost ?? null);
  if (other !== undefined) connectFormer(db, { ...account, id: other });
}

/**
 * Find the accounts that were removed in 4.4.0 or before by the mails they left, and take away what is listed twice
 * where such a mailbox was connected again.
 */
export function findFormerAccounts(db: Database): void {
  db.exec(`
    INSERT OR IGNORE INTO mod_email_former_accounts (id)
    SELECT DISTINCT account_id FROM mod_emails
    WHERE account_id <> 'default' AND account_id NOT IN (SELECT id FROM mod_email_accounts)
  `);
  const pairs = db.query<{ former: string; now: string }, []>(
    `WITH f AS (
       SELECT account_id, uid, message_id, thread_id FROM mod_emails
       WHERE message_id IS NOT NULL AND account_id IN (SELECT id FROM mod_email_former_accounts)
     ), n AS (
       SELECT account_id, uid, message_id, thread_id FROM mod_emails
       WHERE message_id IS NOT NULL AND account_id IN (SELECT id FROM mod_email_accounts)
     )
     -- The same mail under the same number, and none that differ under one
     SELECT f.account_id AS former, n.account_id AS now FROM f JOIN n ON n.uid = f.uid
     GROUP BY 1, 2 HAVING MIN(n.message_id = f.message_id) = 1
     UNION
     -- The same mail in a conversation that Gmail or Outlook numbered
     SELECT f.account_id, n.account_id FROM f JOIN n ON n.message_id = f.message_id
     WHERE f.uid IS NULL AND n.uid IS NULL AND n.thread_id = f.thread_id AND f.thread_id NOT LIKE '${LOCAL_THREAD}%'`,
  ).all();
  const isTaken = new Set<string>();
  for (const { former, now } of pairs) {
    if (!isTaken.has(former)) takeOverMails(db, former, now);
    isTaken.add(former);
  }
}
