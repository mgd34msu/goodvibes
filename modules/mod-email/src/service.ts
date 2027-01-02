import type { Database } from 'bun:sqlite';
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import {
  fileText, firstChars, HeldKeys, placesFor, unrefTimer, whyNotRead, type FoundFile, type KeyLookUp, type OutsideKey, type PdfQuestion,
} from '@goodvibes/contracts';
import { CALL_LIMIT_MS, withCallLimit } from '@goodvibes/judgment';
import { runSchemaMigrations, runStatements, type SchemaMigrationSpec, type TableReads } from '@goodvibes/kernel';
import type { ExposureTracker } from '@goodvibes/policy';
import { doInSteps, Pace } from '@goodvibes/sandbox';

const MOD_EMAIL_V1_DDL = `
  CREATE TABLE IF NOT EXISTS mod_emails (
    id TEXT PRIMARY KEY,
    folder TEXT NOT NULL,
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    subject TEXT NOT NULL,
    body TEXT NOT NULL,
    received_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mod_email_attachments (
    id TEXT PRIMARY KEY,
    email_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    content_base64 TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_email_attachments_email ON mod_email_attachments(email_id);
`;
export const SWITCHED_OFF = 'Email was switched off in GoodVibes meanwhile, or GoodVibes stopped.';
const EMAIL_ADDITIVE_COLS: readonly (readonly [string, string])[] = [
  ['account_id', 'TEXT'], ['thread_id', 'TEXT'], ['message_id', 'TEXT'],
  ['in_reply_to', 'TEXT'], ['references_hdr', 'TEXT'], ['uid', 'INTEGER'],
  ['flags_json', 'TEXT'], ['triage_status', 'TEXT'],
];
const MOD_EMAIL_MIGRATIONS: readonly SchemaMigrationSpec[] = [{
  version: 1,
  name: 'mod_email_v1_baseline',
  checksumSource: `${MOD_EMAIL_V1_DDL}\n-- additive-v1:${EMAIL_ADDITIVE_COLS.map(([c]) => c).join(',')}`,
  up(db: Database): void {
    runStatements(db, MOD_EMAIL_V1_DDL);
    const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_emails)').all().map((c) => c.name));
    for (const [col, type] of EMAIL_ADDITIVE_COLS) {
      if (!cols.has(col)) db.exec(`ALTER TABLE mod_emails ADD COLUMN ${col} ${type}`);
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_emails_thread ON mod_emails(thread_id, received_at ASC)');
  },
}, {
  // Only mails from IMAP servers have a uid. Those stored so far may be cut and carry a wrong date; see mail-repair.ts.
  version: 2,
  name: 'mod_email_v2_reread_imap_mails',
  checksumSource: '-- additive-v2:reread_tries',
  up(db: Database): void {
    const cols = new Set(db.query<{ name: string }, []>('PRAGMA table_info(mod_emails)').all().map((c) => c.name));
    if (!cols.has('reread_tries')) db.exec('ALTER TABLE mod_emails ADD COLUMN reread_tries INTEGER');
    db.exec('UPDATE mod_emails SET reread_tries = 3 WHERE uid IS NOT NULL');
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_emails_reread ON mod_emails(account_id, reread_tries DESC, uid DESC) WHERE reread_tries > 0',
    );
  },
}, {
  // What a fetched mail has attached is listed with it.
  version: 3,
  name: 'mod_email_v3_received_attachments',
  checksumSource: '-- additive-v3:mod_email_attachments.remote_place,mod_emails.attachment_tries',
  up(db: Database): void {
    const has = (table: string, col: string): boolean =>
      db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
    if (!has('mod_email_attachments', 'remote_place')) db.exec('ALTER TABLE mod_email_attachments ADD COLUMN remote_place TEXT');
    if (!has('mod_emails', 'attachment_tries')) db.exec('ALTER TABLE mod_emails ADD COLUMN attachment_tries INTEGER');
  },
}, {
  // All texts of a mail are kept, and where its files stand between them.
  version: 4,
  name: 'mod_email_v4_whole_mails',
  checksumSource: '-- additive-v4:mod_email_attachments.text_at',
  up(db: Database): void {
    const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_email_attachments)').all();
    if (!cols.some((c) => c.name === 'text_at')) db.exec('ALTER TABLE mod_email_attachments ADD COLUMN text_at INTEGER');
  },
}, {
  // Where a mail wants its answers to go.
  version: 5,
  name: 'mod_email_v5_reply_to',
  checksumSource: '-- additive-v5:mod_emails.reply_to',
  up(db: Database): void {
    const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_emails)').all();
    if (!cols.some((c) => c.name === 'reply_to')) db.exec('ALTER TABLE mod_emails ADD COLUMN reply_to TEXT');
  },
}, MAIL_LIST_MIGRATION, {
  // Every mail fetched so far is asked for again, until it is here or gone, for what versions 3 to 5 added; see
  // mail-repair.ts.
  version: 7,
  name: 'mod_email_v7_ask_until_answered',
  checksumSource: '-- additive-v7:mod_emails.refusals,mod_emails.ask_at',
  up(db: Database): void {
    runStatements(db, `
      DROP INDEX IF EXISTS idx_emails_reread;
      DROP INDEX IF EXISTS idx_emails_attachment_tries;
      ALTER TABLE mod_emails RENAME COLUMN attachment_tries TO refusals;
      ALTER TABLE mod_emails ADD COLUMN ask_at INTEGER;
      UPDATE mod_emails SET refusals = 0, ask_at = 0 WHERE id LIKE 'ext\\_%' ESCAPE '\\';
      CREATE INDEX idx_emails_to_ask_for ON mod_emails(account_id, refusals, received_at DESC, ask_at) WHERE refusals IS NOT NULL;
    `);
  },
}, {
  // The mails of a removed account go to the one its mailbox is connected as later; see removed-accounts.ts.
  version: 8,
  name: 'mod_email_v8_former_accounts',
  checksumSource: '-- additive-v8:mod_email_former_accounts,idx_emails_account',
  up(db: Database): void {
    runStatements(db, EMAIL_ACCOUNTS_DDL);
    db.exec(MAIL_WALKS_DDL);
    db.exec('CREATE INDEX IF NOT EXISTS idx_emails_account ON mod_emails(account_id, received_at)');
    findFormerAccounts(db);
  },
}, MAIL_WALKS_MIGRATION, GONE_DRAFTS_MIGRATION, FILE_PIECES_MIGRATION, SENT_MAILS_MIGRATION, {
  // A file that a mail got as a copy is found by the id of the first one, which can be gone with its draft.
  version: 13,
  name: 'mod_email_v13_copies_of_files',
  checksumSource: '-- additive-v13:mod_email_attachments.copy_of',
  up(db: Database): void {
    const cols = db.query<{ name: string }, []>('PRAGMA table_info(mod_email_attachments)').all();
    if (!cols.some((c) => c.name === 'copy_of')) db.exec('ALTER TABLE mod_email_attachments ADD COLUMN copy_of TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_email_attachments_copy ON mod_email_attachments(copy_of) WHERE copy_of IS NOT NULL');
  },
}, LONG_TEXTS_MIGRATION, DRAFT_COPIES_MIGRATION, SETTINGS_MAILBOX_MIGRATION, RETURNED_MAILS_MIGRATION, DRAFT_ORIGIN_MIGRATION, STORED_TWICE_MIGRATION];
import {
  askGmailForThread,
  askOutlookForSentId,
  askOutlookForThread,
  bareSubject,
  CLOCKS_APART_MS,
  fetchAnswersInto,
  LOCAL_THREAD,
  localThread,
  mailSaysInSteps,
  referenceTo,
  threadOfMail,
  type MailThread,
} from './reply-threading.ts';
import {
  EMAIL_ACCOUNTS_DDL,
  EmailAccountRegistry,
  runSingleFlight,
  SignInOverError,
  type EmailAccountProvider,
  type EmailAccountRecord,
  type SingleFlightEntry,
} from './accounts.ts';
import { AddedFiles, newFileId, NO_MAIL, type ArrivedPart, type FileElsewhere, type FilePiece, type NamedFile } from './outgoing-attachments.ts';
import {
  fetchGmailFile,
  fetchOutlookFile,
  findGmailMail,
  findOutlookMail,
  mailApi,
  OUTLOOK_MAILBOX,
  type AccountRequest,
  type MailApi,
} from './api-attachments.ts';
import { emailStyleProfileBattery, imapRefusalReadingBattery } from './batteries.ts';
import { DRAFT_COPIES_MIGRATION, DraftCopies } from './imap-draft-sync.ts';
import { findFormerAccounts, otherNames, takeOverMails } from './removed-accounts.ts';
import {
  deleteGmailDraft,
  fetchGmailMail,
  GMAIL_PROFILE,
  listGmailIds,
  readGmailProfile,
  storedGmailFolder,
  type GmailMailChange,
  type GmailRequest,
} from './gmail.ts';
import { syncGmail, walkGmail } from './gmail-sync.ts';
import { DRAFT_ORIGIN_MIGRATION, GONE_DRAFTS_MIGRATION, GoneDrafts, type GoneDraft } from './deleted-drafts.ts';
import { GrowingPauses } from './backoff.ts';
import {
  ALLOWED_OP_MAIL_SECRET_REF_RE,
  assertNoHeaderInjection,
  DISALLOWED_INTERNAL_MAIL_SECRET_REF_RE,
  formatDecodedAddressHeader,
  inMemory,
  isForeignMail,
  normalizeEmailSessionId,
  outgoingFile,
  parseRecipients,
  readAttachment,
  readLargeAttachment,
  replyAddresses,
  sanitizeInboundHeader,
  SINGLE_EMAIL_RE,
  UNRESOLVED_MAIL_SECRET_REF_RE,
  VALID_FOLDERS,
  type AttachmentPiece,
  type EmailFolder,
  type EmailMessageRecord,
  type EmailSenderFn,
  type EmailTransportOptions,
} from './headers-and-attachments.ts';
import { withDrafts } from './imap-drafts.ts';
import { fetchNewViaImap, numbersInInbox, walkInbox } from './imap-inbox.ts';
import { fetchImapFile, isOtherMail, readStoredImapMails } from './imap-known-mail.ts';
import { withSentFolder } from './imap-session.ts';
import { UNKNOWN_SENDER, type ImapFetchedMessage, type ImapMailbox } from './imap.ts';
import { extractCanonicalEmailAddress, InboundMailSupervisor } from './inbound-supervisor.ts';
import { FILE_PIECES_MIGRATION, KeptFiles } from './attachment-store.ts';
import { LONG_TEXTS_MIGRATION, LongTexts, readWhole, SHORTEST_BEGINNING, WHOLE_TEXT, type HeldText, type StoredText } from './large-mail-text.ts';
import { sameForAddress } from './mail-address.ts';
import { assertFileFits, MailEndUnknownError, sendWithGmail, type Sending } from './mail-handover.ts';
import { MAIL_LIST_MIGRATION, pageOfMails, readsOfMails, type MailRows } from './mail-list.ts';
import {
  dropWalks,
  GAP,
  MAIL_WALKS_DDL,
  MAIL_WALKS_MIGRATION,
  openGap,
  readWalk,
  saveWalk,
  type FetchedMail,
  type Reached,
  type WalkWish,
} from './mailbox-backfill.ts';
import {
  base64Of,
  composeRfc5322Message,
  decodeRfc2047,
  isComposedMessageId,
  type ComposedMail,
  type MimeAttachmentSpec,
  type OutgoingFile,
} from './mime.ts';
import {
  isIncompleteMail, keepAnswers, lookAtOldMails, waitingMail,
  type FoundMail, type ImapHead, type MailAnswer, type OldMail, type OldMailLookUp,
} from './mail-repair.ts';
import { OlderMails, type MailboxOnServer, type OnServer } from './server-mail-list.ts';
import { outlookIdsInInbox, readOutlookMail, syncOutlook, walkOutlook } from './outlook-sync.ts';
import { orLost, pinnedEmailHttpsFetch, type MailRequestInit } from './pinned-transport.ts';
import {
  attachmentsOfListed,
  attachmentsOfMails,
  keepReceivedAttachments,
  type AttachmentPlace,
  type ListedAttachment,
  type MailAttachments,
} from './received-attachments.ts';
import { RETURNED_MAILS_MIGRATION, ReturnedMails, STORED_TWICE_MIGRATION } from './returned-mails.ts';
import { lookOfDraft, SENT_MAILS_MIGRATION, SentMails, type HandedOver, type MissingCopy, type SentDraft } from './sent-mails.ts';
import { nameOfGmail, nameOfImap, SETTINGS_MAILBOX_MIGRATION, SettingsMailbox } from './settings-mailbox.ts';
import { sendViaSmtp } from './smtp.ts';

/** So much of a file goes into one answer; as a multiple of three it leaves pieces that fit together as base64 too. */
const FILE_PIECE_BYTES = 6 * 1024 * 1024;
/** An opened file stays in memory this long, for its next piece or for saving it after a look. */
const KEEP_OPENED_MS = 2 * 60_000;
/** So much of a file is compared with what a session sends out later. */
const MAX_COMPARED_BYTES = 192 * 1024;

interface AttachmentRow extends ListedAttachment {
  /** The file itself, for one that was stored before 4.5.0. */
  readonly contentBase64: string;
  /** Where the file lies in the mail account, for one that is not stored here. */
  readonly remotePlace: string | null;
  /** The first one of the files that this is a copy of. */
  readonly copyOf: string | null;
}

const isKeptHere = ({ contentBase64, remotePlace }: AttachmentRow): boolean => !contentBase64 && remotePlace === null;

/** Throws when the mail service of an account does not take a file of this size, so that it isn't brought here in vain. */
function assertTaken(provider: EmailAccountProvider | undefined, { name, sizeBytes }: FoundFile): void {
  if (provider === 'gmail-oauth') assertFileFits('Gmail', { filename: name, sizeBytes });
  if (provider === 'msgraph-oauth') assertFileFits('Outlook', { filename: name, sizeBytes });
}

const notHere = ({ name }: Pick<NamedFile, 'name'>): Error => new Error(`"${name}" is not here any more. Add it again.`);

type FileOfMail = OutgoingFile & { readonly id: string; readonly copyOf?: string | undefined };

/** The id under which a fetched mail is stored; the same mail always gets the same one. */
function externalMailId(externalId: string): string {
  return `ext_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
}

/** What a mail in Gmail is known as here, of which `externalMailId` makes its id. */
function gmailExternalId(accountId: string, gmailId: string): string {
  return accountId === 'default' ? `gmail_${gmailId}` : `gmail:${accountId}:${gmailId}`;
}

/** The id of a mail sent from here through Gmail, by the id Gmail gave it, so that its copy there is recognized. */
function sentMailId(externalId: string): string {
  return `sent_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
}

const isDraftOfGmail = (id: string): boolean => id.startsWith('ext_');

/** A mail as it stands in the database. */
interface MailRow extends StoredText {
  readonly id: string;
  readonly folder: string;
  readonly from_addr: string;
  readonly to_addr: string;
  readonly subject: string;
  readonly received_at: number;
  readonly account_id?: string | null;
  readonly thread_id?: string | null;
  readonly message_id?: string | null;
  readonly in_reply_to?: string | null;
  readonly references_hdr?: string | null;
  readonly uid?: number | null;
  readonly flags_json?: string | null;
  readonly triage_status?: string | null;
  /** The account a draft was fetched from, when it has gone over to another one since. */
  readonly came_from?: string | null;
  readonly reply_to?: string | null;
}

/** What a mail leaves that was taken out of the database. */
interface LeftOfMail {
  /** The files it had. */
  readonly files: readonly string[];
  /** Files that were made for sending it, of which it is not known whether that came to an end. */
  readonly copies: readonly string[];
}

/** A stored mail as it goes into its mailbox. `sent` has what it was sent with. */
function composedOf(
  { fromAddr, toAddr, subject, body, inReplyTo, references }: EmailMessageRecord,
  files: readonly OutgoingFile[],
  signal: AbortSignal,
  sent: { readonly messageId?: string | undefined; readonly date?: Date } = {},
): Promise<ComposedMail> {
  return composeRfc5322Message({
    ...sent, from: fromAddr, to: toAddr, subject, body, inReplyTo, references: references?.split(/\s+/).filter(Boolean), files,
  }, signal);
}

function canSendMail(account: EmailAccountRecord): boolean {
  return account.provider !== 'imap-smtp' || Boolean(account.smtpHost);
}

function describeAccount(account: EmailAccountRecord): string {
  return `${account.label} (${account.emailAddress})`;
}

const signInMissing = (account: EmailAccountRecord): Error => (
  new Error(`The mail server, the user name or the password of ${describeAccount(account)} is missing. Connect this mailbox again.`)
);

const SETTINGS_MAILBOX = 'the mailbox set up in the settings';

interface SettingsMailboxInfo {
  readonly address?: string | undefined;
  /** False when only its IMAP server is set up. */
  readonly canSend?: boolean | undefined;
  readonly problem?: string | undefined;
}
const GMAIL_KEY = 'GMAIL_ACCESS_TOKEN';
/** What the mailbox set up in the settings needs when it is not one of Gmail. */
const SERVER_KEYS = ['IMAP', 'SMTP'].flatMap((server) => ['PASSWORD', 'HOST', 'USER', 'PORT'].map((part) => `${server}_${part}`));

/** So many mailboxes are asked together, and the next when one has answered. One that does not answer leaves room for the others. */
const ASKED_AT_ONCE = 3;

/** What the mails from the IMAP mailbox of the settings are known by here. Up to 4.7.1 the user was left out. */
const namesInMails = ({ host, user }: Pick<ImapMailbox, 'host' | 'user'>): readonly [string, string] => [`${host}:${user}`, host];

/** A mailbox on an IMAP server. */
interface ImapSource {
  readonly mailbox: ImapMailbox;
  /** Whether a stored mail had this number there. */
  readonly hadNumber: (mailId: string, numbering: number, uid: number) => boolean;
}

/** A mailbox that mails are fetched from: a connected account, or the one set up in the settings. */
type ConnectedMailbox = {
  /** As it is written in its mails; `default` is the one set up in the settings. */
  readonly accountId: string;
  /** Up to where it was fetched is kept under this name. */
  readonly key: string;
  readonly address?: string | undefined;
  /** What a mail is known as here; see `namesOfMails`. */
  readonly nameOf: (externalId: (name: string) => string, messageId?: string) => string;
  /** Whether it is not connected any more, or as something else. */
  readonly isGone: () => boolean;
} & ({ readonly kind: 'gmail' | 'outlook' } | { readonly kind: 'imap'; readonly source: ImapSource });

type NewMail = Pick<ImapFetchedMessage, 'receivedAt' | 'arrivedAt'>;

/** In place of `new` for a mail that came in and that its server has not sent yet. */
const UNSENT_NEWS = 'not sent yet';

/** What is known of a mail on an IMAP server; of some only the Message-ID. */
type MailOnImap = Partial<Pick<ImapFetchedMessage, 'messageId' | 'fromAddr' | 'subject' | 'receivedAt'>>;

/** A mail as it is compared with those that are waited for. */
type MailToCompare = Parameters<InboundMailSupervisor['triagePersistedInbound']>[0];

/** A mail that came in while nobody looked can carry an earlier date than the last one that was here. */
const GAP_MARGIN_MS = 2 * 24 * 3600_000;

/** What came in for the mailbox set up in the settings. */
interface InboundSync {
  readonly synced: number;
  readonly provider: 'imap' | 'gmail' | 'none';
  readonly goesOn?: boolean | undefined;
}

export interface OutgoingMail {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly fromAddr?: string | undefined;
  readonly accountId?: string | undefined;
  /** The id of the stored mail this answers; `inReplyTo` and `references` then come from it. */
  readonly repliesTo?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
  readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
  /** Files to go along with this one: those with an id were added before, or are in any mail. */
  readonly files?: readonly (NamedFile | FileElsewhere)[] | undefined;
  /** The stored draft this goes on with. Its files go along, it says which mail this answers, and it is deleted when this was sent. */
  readonly draftId?: string | undefined;
  /** When the version of the draft was saved that the sender had before them. One that was saved later is kept. */
  readonly draftSavedAt?: number | undefined;
  /** The files that version had. They go along, and not those of a later one. */
  readonly draftFiles?: readonly NamedFile[] | undefined;
  /** The ids of files of the draft that are not to go along. */
  readonly takenOff?: readonly string[] | undefined;
}

/** A mail that is to be kept as a draft. */
export interface MailToKeep {
  /** The draft it goes on with, which is replaced. */
  readonly id?: string | undefined;
  readonly toAddr: string;
  readonly subject: string;
  readonly body: string;
  readonly fromAddr?: string | undefined;
  /** The id of the stored mail this answers; `inReplyTo` and `references` then come from it. */
  readonly repliesTo?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  readonly accountId?: string | undefined;
}

/** One that can have files, and go on with a version of a draft that isn't the last any more. */
export interface MailWithFilesToKeep extends MailToKeep {
  /**
   * When the version of the draft was saved that this goes on with. When the draft says something else since then, or
   * is gone, this becomes a draft of its own.
   */
  readonly draftSavedAt?: number | undefined;
  /** The files that version had. */
  readonly draftFiles?: readonly NamedFile[] | undefined;
  /** Files that were added before, or are in any mail, for it to have too. */
  readonly files?: readonly NamedFile[] | undefined;
  /** The ids of files it is not to have any more. */
  readonly takenOff?: readonly string[] | undefined;
  readonly syncRemote?: boolean | undefined;
}

/** A draft that was put into a mailbox on an IMAP server. */
interface SyncedDraft {
  readonly draftId: string;
  readonly accountId: string;
  readonly mailbox: string;
  readonly appended: boolean;
  /** Why the copy from before is still in the mailbox beside the new one. The next syncs try to delete it again. */
  readonly earlierCopyStaysBecause?: string;
}

export type SavedDraft = EmailMessageRecord & Pick<SyncedDraft, 'earlierCopyStaysBecause'> & {
  readonly syncedMailbox?: string;
  /** Why the draft is stored here only, and not in the mailbox of its account. */
  readonly notInMailboxBecause?: string;
  /** The draft it was to replace says something else by now. It is still there, and this is another one. */
  readonly draftStays?: true;
  /** The names of files it was to have, and that are nowhere here any more. */
  readonly filesGone?: readonly string[];
};

/** What was typed into a draft (`id`) or an answer (`repliesTo`), and is neither saved nor sent. */
export type TypedMail = Omit<MailWithFilesToKeep, 'fromAddr' | 'syncRemote'>;

/** What became of it. Nothing yet while the draft or the answered mail is still here. */
export interface KeptTypedMail extends Pick<SavedDraft, 'filesGone'> {
  readonly isSaved?: true;
  /** The same went out by now. */
  readonly isSent?: true;
  /** It is gone, and this could not be made a draft. Whoever has the text keeps it. */
  readonly notSavedBecause?: string;
}

/** What became of the draft a mail was sent from, unless it is gone. */
interface DraftOfSent {
  /** It is still to be deleted there; `leftOfDraft` says what came of it. */
  readonly stillIn?: 'Gmail';
  /** It says something else by now, and is still among the drafts. */
  readonly draftStays?: true;
}

export type SentMail = EmailMessageRecord & DraftOfSent;

/** A mail without its text, which can be long. */
type MailHead = Omit<EmailMessageRecord, 'body'>;

/** One page of a folder or a search. */
interface WantedMails {
  readonly folder?: EmailFolder | undefined;
  readonly query?: string | undefined;
  readonly limit: number;
  readonly offset?: number | undefined;
  /** So much of each text is given, with "…" where it goes on; all of it when left out. */
  readonly previewChars?: number | undefined;
  readonly sessionId?: string | undefined;
}

export class EmailService {
  readonly accounts: EmailAccountRegistry;
  readonly supervisor: InboundMailSupervisor;
  /** For the lists of mails. */
  private readonly reads: TableReads;
  /** The mails that are still only on their server. */
  readonly older: OlderMails;
  private readonly disposeController = new AbortController();
  private readonly inFlightAccountSyncs = new Map<string, SingleFlightEntry<Awaited<ReturnType<EmailService['syncAccount']>>>>();
  private readonly accountPollBackoff = new Map<string, {
    readonly consecutiveFailures: number;
    readonly nextEligibleAt: number;
    /** Only another sign-in changes that. */
    readonly isRefused: boolean;
  }>();
  /** Why the last sync of a mailbox failed. */
  private readonly problems = new Map<string, string>();
  private readonly heldKeys = new HeldKeys((accountId) => this.keysOutside(accountId));
  /** Those without which no mails come. The ones for sending don't keep them. */
  private readonly heldKeysToRead = new HeldKeys((accountId) => this.keysOutside(accountId, true));
  private isPolling = false;
  private readonly inboundSyncs = new Map<string, SingleFlightEntry<InboundSync>>();
  /** Accounts whose stored mails without labels were put into the folders Gmail has them in, since this service started. */
  private readonly gmailFoldersChecked = new Set<string>();
  /** Accounts for which Gmail could not say what changed since the last sync. */
  private readonly gmailChangesMissed = new Set<string>();
  /** Accounts that are being asked for what their stored mails miss. */
  private readonly catchingUp = new Set<string>();
  /** Mailboxes from which the mails are being fetched that came in while they were not followed. */
  private readonly closingGaps = new Set<string>();
  private readonly completingMails = new Map<string, SingleFlightEntry<void>>();
  private readonly openingFiles = new Map<string, SingleFlightEntry<Buffer>>();
  private readonly keepingTyped = new Map<string, SingleFlightEntry<KeptTypedMail>>();
  /** Every file that is being sent in pieces, and of those sent whole the last one, by attachment. */
  private readonly openedFiles = new Map<string, {
    readonly bytes: Buffer; readonly isSentWhole: boolean; readonly timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly pollingAccounts = new Set<string>();
  /** Those that were due at the last look and have not been asked yet. */
  private dueAccounts: Iterator<string> = [].values();
  private readonly draftsOnTheWay = new Set<string>();
  private readonly sentMails: SentMails;
  private readonly returnedMails: ReturnedMails;
  readonly settingsMailbox: SettingsMailbox;
  /** Hears when another mailbox is set up in the settings. */
  onSettingsMailbox: (() => void) | undefined;
  /** Mailboxes in which the sent mails and the copies of drafts are being looked at. */
  private readonly tidying = new Set<string>();
  /** When a sent mail is looked for or put into its mailbox again, by its id. */
  private readonly sentMailPauses = new GrowingPauses();
  private readonly goneDrafts: GoneDrafts;
  private readonly draftCopies: DraftCopies;
  private readonly keptFiles: KeptFiles;
  private readonly longTexts: LongTexts;
  /** The files that wait for a mail that is still written. */
  readonly addedFiles: AddedFiles;
  private pollIntervalMs = 60_000;
  private disposed = false;
  private isChangeOnItsWay = false;

  /** Lets the lists of mails read theirs anew. */
  readonly mailsChanged = (): void => {
    if (this.isChangeOnItsWay || !this.transport?.onMailsChanged) return;
    this.isChangeOnItsWay = true;
    setImmediate(() => {
      this.isChangeOnItsWay = false;
      if (!this.disposed) this.transport?.onMailsChanged?.();
    });
  };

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

  isVerifiedSession(sessionId: string): boolean {
    if (this.transport?.isKnownSession) return this.transport.isKnownSession(sessionId);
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
    return true;
  }

  constructor(
    private readonly db: Database,
    private readonly exposure?: ExposureTracker,
    private readonly sender?: EmailSenderFn,
    private readonly transport?: EmailTransportOptions,
  ) {
    runSchemaMigrations(this.db, 'mod-email', MOD_EMAIL_MIGRATIONS, {
      allowBaselineChecksumAdoption: true,
    });
    const refResolverAsync = this.transport?.secretResolverAsync ?? this.transport?.vaultSecretResolverAsync;
    this.accounts = new EmailAccountRegistry(
      this.db,
      this.transport?.secretStore,
      this.transport?.fetchImpl ?? fetch,
      this.transport?.dnsLookupFn,
      refResolverAsync,
      this.disposeController.signal,
      this.transport?.outsideKey,
    );
    this.supervisor = new InboundMailSupervisor(this.db, this.transport?.onTriageNotice);
    this.reads = readsOfMails(this.db, this.transport?.readApart);
    this.sentMails = new SentMails(this.db);
    this.returnedMails = new ReturnedMails(this.db);
    this.settingsMailbox = new SettingsMailbox(this.db);
    this.goneDrafts = new GoneDrafts(this.db, (draft) => this.deleteDraftInGmail(draft));
    this.draftCopies = new DraftCopies(this.db);
    this.keptFiles = new KeptFiles(this.db, this.transport?.writeInSteps);
    this.longTexts = new LongTexts(this.db, this.transport?.writeInSteps);
    this.addedFiles = new AddedFiles(this.db, this.keptFiles, this.transport?.writeLarge);
    this.older = new OlderMails({
      db: this.db,
      mailboxes: this.mailboxesOnServer,
      firstFetched: (key) => {
        const account = this.accounts.getAccount(key);
        return account
          ? this.firstFetched(key, account.provider === 'imap-smtp')
          : this.firstFetched('default', !key.startsWith('default-gmail'));
      },
      step: (key, wish, signal) => this.stepToOlder(key, wish, signal),
    });
    if (typeof this.transport?.pollIntervalMs === 'number' && this.transport.pollIntervalMs > 0) {
      this.startAutoSync(this.transport.pollIntervalMs);
    }
  }

  /** Start background inbound polling across all registered email accounts via InboundMailSupervisor. */
  startAutoSync(intervalMs = 60_000): void {
    if (this.disposed) return;
    const clampedInterval = Math.max(15_000, Number.isFinite(intervalMs) ? Math.floor(intervalMs) : 60_000);
    this.pollIntervalMs = clampedInterval;
    // Every account goes on for as long as its server answers, and none is asked twice at a time.
    this.supervisor.startPolling(clampedInterval, async () => {
      const mailboxes = [...this.accounts.listAccounts().map(({ id }) => id), 'default'];
      for (const staleId of [...this.accountPollBackoff.keys(), ...this.problems.keys()].filter((id) => !mailboxes.includes(id))) {
        this.accountPollBackoff.delete(staleId);
        this.problems.delete(staleId);
      }
      const now = Date.now();
      const due = mailboxes.filter((id) => now >= (this.accountPollBackoff.get(id)?.nextEligibleAt ?? 0));
      // When nothing works it is probably the network, and that can be back at any moment. A refused sign-in stays refused.
      const isAnyDueAccount = due.some((id) => id !== 'default');
      const asked = isAnyDueAccount ? due : mailboxes.filter((id) => due.includes(id) || !this.accountPollBackoff.get(id)?.isRefused);
      this.dueAccounts = asked.values();
      for (let begun = 0; begun < ASKED_AT_ONCE; begun += 1) void this.pollDueAccounts();
    }, this.transport?.whenStarted?.());
    this.isPolling = true;
  }

  /** Asks one after the other of those that are due, until none is left. What is much goes on by itself after its first part. */
  private async pollDueAccounts(): Promise<void> {
    for (let next = this.dueAccounts.next(); !next.done && !this.disposed; next = this.dueAccounts.next()) {
      const accountId = next.value;
      await new Promise<void>((resolve) => { void this.pollAccount(accountId, resolve); });
    }
  }

  /**
   * What is wrong with a mailbox: the keys to read it are not here yet, the last sync failed, or the keys to send are not
   * here yet. `default` is the one set up in the settings.
   */
  problemOf(accountId: string): string | undefined {
    const awaited = this.heldKeys.awaited(accountId);
    return this.heldKeysToRead.awaited(accountId) ?? this.problems.get(accountId) ?? awaited;
  }

  /** What is known of the keys of a mailbox that another password manager keeps. */
  private keysOutside(accountId: string, isToRead = false): readonly (OutsideKey | undefined)[] {
    if (accountId !== 'default') return this.accounts.keysOutside(accountId);
    const { outsideKey, secretStore, env = process.env } = this.transport ?? {};
    const isAtGmail = secretStore?.has?.(GMAIL_KEY) || Boolean(env[GMAIL_KEY]?.trim());
    return [...(isAtGmail ? [GMAIL_KEY] : SERVER_KEYS), 'SMTP_FROM'].map((key) => (isToRead && key.startsWith('SMTP_') ? undefined : outsideKey?.(key)));
  }

  /** Another password manager gave a key, or said why it doesn't: the lists show that, and mailboxes that failed without the key are asked again. */
  outsideKeysHeard(): void {
    const toRead = this.heldKeysToRead.changed();
    for (const { id, isGiven } of toRead) {
      if (!isGiven || !this.problems.has(id)) continue;
      this.accountPollBackoff.delete(id);
      if (this.isPolling) void this.pollAccount(id);
    }
    if (this.heldKeys.changed().length + toRead.length === 0) return;
    // Older mails were not asked for without the key, and are now.
    for (const { key } of this.mailboxesOnServer()) {
      const accountId = this.accounts.getAccount(key)?.id ?? 'default';
      if (toRead.some(({ id }) => id === accountId)) this.older.answersAgain(key);
    }
    this.mailsChanged();
  }

  /** A mailbox was connected, or connected again with another sign-in: what went wrong before does not count any more. */
  mailboxConnected(accountId: string): void {
    // Mails that were there twice are gone now, with their texts and files.
    this.clearLeftovers();
    this.accountPollBackoff.delete(accountId);
    this.problems.delete(accountId);
    if (this.isPolling) void this.pollAccount(accountId);
  }

  /** Keeps the reason when a sync fails, for the list of the mailboxes. */
  private async noting<T>(accountId: string, sync: () => Promise<T>, stop?: AbortSignal): Promise<T> {
    const gen = this.accounts.getAccountGeneration(accountId);
    let problem: string | undefined;
    try {
      return await sync();
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      const isOver = this.disposed || stop?.aborted || gen !== this.accounts.getAccountGeneration(accountId);
      if (!isOver && this.problems.get(accountId) !== problem) {
        if (problem === undefined) this.problems.delete(accountId);
        else this.problems.set(accountId, problem);
        this.mailsChanged();
      }
    }
  }

  /**
   * Fetches everything that came in for an account, or for the mailbox set up in the settings (`default`). Tells
   * `onAnswer` when the first part is here, or none comes.
   */
  private async pollAccount(accountId: string, onAnswer: () => void = () => {}): Promise<void> {
    if (this.pollingAccounts.has(accountId)) {
      onAnswer();
      return;
    }
    this.pollingAccounts.add(accountId);
    const gen = this.accounts.getAccountGeneration(accountId);
    const isStillThatOne = (): boolean => gen === this.accounts.getAccountGeneration(accountId);
    try {
      let goesOn: boolean | undefined = true;
      while (goesOn && !this.disposed) {
        ({ goesOn } = accountId === 'default' ? await this.syncInbound(20) : await this.syncAccount(accountId, 20));
        onAnswer();
      }
      this.accountPollBackoff.delete(accountId);
    } catch (err) {
      // Back off repeatedly failing accounts
      if (isStillThatOne()) {
        const failures = (this.accountPollBackoff.get(accountId)?.consecutiveFailures ?? 0) + 1;
        const backoffMs = Math.min(15 * 60_000, this.pollIntervalMs * (2 ** Math.min(failures - 1, 4)));
        this.accountPollBackoff.set(accountId, {
          consecutiveFailures: failures, nextEligibleAt: Date.now() + backoffMs, isRefused: err instanceof SignInOverError,
        });
      }
    } finally {
      this.pollingAccounts.delete(accountId);
      onAnswer();
    }
    // Connected again while it was at it.
    if (!isStillThatOne() && this.accounts.getAccount(accountId)) await this.pollAccount(accountId);
  }

  private mapEmailRow(row: MailRow): EmailMessageRecord {
    return { ...this.headOfRow(row), body: readWhole(this.db, row) };
  }

  private headOfRow(r: MailRow): MailHead {
    let flags: string[] | undefined;
    if (r.flags_json) {
      try {
        const parsed = JSON.parse(r.flags_json) as unknown;
        if (Array.isArray(parsed)) flags = parsed.filter((x): x is string => typeof x === 'string');
      } catch { /* ignore */ }
    }
    return {
      id: r.id,
      folder: r.folder as EmailFolder,
      fromAddr: r.from_addr,
      toAddr: r.to_addr,
      ...(r.reply_to ? { replyTo: r.reply_to } : {}),
      subject: r.subject,
      receivedAt: r.received_at,
      ...(r.account_id ? { accountId: r.account_id } : {}),
      ...(r.thread_id ? { threadId: r.thread_id } : {}),
      ...(r.message_id ? { messageId: r.message_id } : {}),
      ...(r.in_reply_to ? { inReplyTo: r.in_reply_to } : {}),
      ...(r.references_hdr ? { references: r.references_hdr } : {}),
      ...(r.uid !== null && r.uid !== undefined ? { uid: r.uid } : {}),
      ...(flags ? { flags } : {}),
      ...(r.triage_status ? { triageStatus: r.triage_status } : {}),
    };
  }

  /** Stored mails for whoever reads them. Reading what others wrote marks the session of an agent as externally exposed. */
  private mailsFor(
    rows: readonly MailRow[],
    sessionId: string | undefined,
    attached = attachmentsOfMails(this.db, rows.map((row) => row.id)),
  ): EmailMessageRecord[] {
    const isVerified = sessionId !== undefined && rows.some(isForeignMail) && this.isVerifiedSession(sessionId);
    const idsIn = (folder: EmailFolder): string[] => rows.filter((row) => row.folder === folder).map((row) => row.id);
    const mayBeOut = this.sentMails.maybeSent(idsIn('drafts').filter((id) => !this.draftsOnTheWay.has(id)));
    const withoutCopy = this.sentMails.problemsWithCopies(idsIn('sent'));
    return rows.map((row) => {
      const attachments = attached.get(row.id);
      const noCopyBecause = withoutCopy.get(row.id);
      const mail = {
        ...this.mapEmailRow(row),
        ...(attachments ? { attachments } : {}),
        ...(mayBeOut.has(row.id) ? { mayBeOut: true } : {}),
        ...(noCopyBecause !== undefined ? { noCopyBecause } : {}),
      };
      if (sessionId !== undefined && isVerified && isForeignMail(row)) {
        const words = [mail.fromAddr, ...(mail.replyTo ? [mail.replyTo] : []), mail.subject, mail.body, ...(attachments ?? []).map((a) => `${a.filename} ${a.link ?? ''}`)];
        this.exposure?.record(sessionId, 'email', mail.fromAddr);
        this.transport?.taintLedger?.recordRead(sessionId, 'email', mail.fromAddr, words.join('\n'));
      }
      return mail;
    });
  }

  dispose(): void {
    this.disposed = true;
    this.disposeController.abort(new Error(SWITCHED_OFF));
    this.supervisor.stop();
    this.forgetFiles();
  }

  /** Lets go of what was fetched of these files, or of all. */
  private forgetFiles(ids?: readonly string[]): void {
    if (ids?.length === 0) return;
    for (const id of ids ?? this.openedFiles.keys()) this.forgetOpened(id);
    this.transport?.onFilesGone?.(ids);
  }

  private isUnresolvedSecretRef(value: string | undefined): boolean {
    return Boolean(value && UNRESOLVED_MAIL_SECRET_REF_RE.test(value.trim()));
  }

  private failClosedSecretValue(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed) || this.isUnresolvedSecretRef(trimmed)) return undefined;
    return trimmed;
  }

  private async resolveExternalRefAsync(raw: string | undefined, isAtHand = false): Promise<string | undefined> {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    if (DISALLOWED_INTERNAL_MAIL_SECRET_REF_RE.test(trimmed)) {
      return undefined;
    }
    if (ALLOWED_OP_MAIL_SECRET_REF_RE.test(trimmed)) {
      if (isAtHand && this.transport?.outsideKey) return this.failClosedSecretValue(this.transport.outsideKey(trimmed)?.value);
      const resolver = this.transport?.secretResolverAsync ?? this.transport?.vaultSecretResolverAsync;
      // Whoever asked for it says what is missing, and why it was refused.
      const resolved = (await resolver?.(trimmed).catch(() => undefined))?.trim();
      return this.failClosedSecretValue(resolved);
    }
    return this.failClosedSecretValue(trimmed);
  }

  private unreadable(key: string): Error {
    return new Error(whyNotRead(key, this.transport?.outsideKey?.(key)));
  }

  /** `isAtHand`: with what is known now, without waiting for another password manager. */
  private async lookupSavedAsync(key: string, isAtHand: boolean): Promise<{ readonly present: boolean; readonly value: string | undefined }> {
    const kept = isAtHand && this.transport?.secretStore?.has?.(key) ? this.transport.outsideKey?.(key) : undefined;
    if (kept) return { present: true, value: this.failClosedSecretValue(kept.value) };
    if (this.transport?.vaultSecretResolverAsync) {
      const raw = (await this.transport.vaultSecretResolverAsync(key))?.trim();
      if (raw) {
        return { present: true, value: await this.resolveExternalRefAsync(raw) };
      }
    }
    if (this.transport?.secretStore?.getAsync) {
      const raw = (await this.transport.secretStore.getAsync(key))?.trim();
      if (raw) {
        return { present: true, value: await this.resolveExternalRefAsync(raw) };
      }
    }
    const rawSync = this.transport?.secretResolver?.(key)?.trim()
      || this.transport?.secretStore?.get(key)?.trim();
    if (rawSync) {
      return { present: true, value: await this.resolveExternalRefAsync(rawSync) };
    }
    if (!this.transport?.vaultSecretResolverAsync && this.transport?.secretResolverAsync) {
      const raw = (await this.transport.secretResolverAsync(key))?.trim();
      if (raw) return { present: true, value: await this.resolveExternalRefAsync(raw) };
    }
    // What is saved only says where the value is kept, and it can't be read from there.
    return { present: this.transport?.secretStore?.has?.(key) ?? false, value: undefined };
  }

  private async lookupEnvDetailedAsync(key: string, isAtHand = false): Promise<{ readonly present: boolean; readonly value: string | undefined }> {
    const env = this.transport?.env ?? process.env;
    const raw = env[key]?.trim();
    if (!raw) return { present: false, value: undefined };
    return { present: true, value: await this.resolveExternalRefAsync(raw, isAtHand) };
  }

  private async lookupDetailedAsync(key: string, isAtHand = false): Promise<{ readonly present: boolean; readonly value: string | undefined }> {
    const saved = await this.lookupSavedAsync(key, isAtHand);
    return saved.present ? saved : this.lookupEnvDetailedAsync(key, isAtHand);
  }

  private async lookupAsync(key: string, isAtHand = false): Promise<string | undefined> {
    return (await this.lookupDetailedAsync(key, isAtHand)).value;
  }

  /** The token of the Gmail mailbox set up in the settings; undefined when none is set up there. */
  private async configuredGmailToken(isAtHand = false): Promise<string | undefined> {
    const { present, value } = await this.lookupDetailedAsync(GMAIL_KEY, isAtHand);
    if (present && !value) throw this.unreadable(GMAIL_KEY);
    return value;
  }

  private async resolveDefaultMailConfigAsync(
    prefix: 'IMAP' | 'SMTP',
    defaultPort: number,
    isAtHand = false,
  ): Promise<{ readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null> {
    const saved: KeyLookUp = (key) => this.lookupSavedAsync(key, isAtHand);
    const places = await placesFor(`${prefix}_PASSWORD`, saved, (key) => this.lookupEnvDetailedAsync(key, isAtHand));
    const find = async (key: string): Promise<{ readonly value: string; readonly place: KeyLookUp } | undefined> => {
      for (const place of places) {
        const { present, value } = await place(key);
        if (value) return { value, place };
        if (present) throw this.unreadable(key);
      }
      return undefined;
    };
    const pass = await find(`${prefix}_PASSWORD`);
    const host = pass && await find(`${prefix}_HOST`);
    const user = host && await find(`${prefix}_USER`);
    if (!user) return null;
    // A port belongs to the server it is entered with.
    const { value: port } = await host.place(`${prefix}_PORT`);
    return { host: host.value, port: Number.parseInt(port ?? '', 10) || defaultPort, user: user.value, pass: pass.value };
  }

  private async resolveDefaultImapConfigAsync(isAtHand = false): Promise<{ readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null> {
    return this.resolveDefaultMailConfigAsync('IMAP', 993, isAtHand);
  }

  private async resolveDefaultSmtpConfigAsync(isAtHand = false): Promise<{ readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null> {
    return this.resolveDefaultMailConfigAsync('SMTP', 587, isAtHand);
  }

  async ingestInbound(input: Parameters<EmailService['storeInbound']>[0]): Promise<EmailMessageRecord> {
    const id = await this.storeInbound({ ...input, isNews: true });
    this.mailsChanged();
    return (await this.wholeMail(id!))!;
  }

  /** Stores a mail unless it is here, and gives its id. Nothing is stored of a mailbox that is gone. */
  private async storeInbound(input: Parameters<EmailService['storeWithText']>[0], isGone = (): boolean => false): Promise<string | undefined> {
    const text = await this.longTexts.keep(input.body);
    try {
      return isGone() ? undefined : this.storeWithText(input, text);
    } finally {
      text.letGo();
    }
  }

  private storeWithText(input: {
    readonly fromAddr: string;
    readonly rawFromAddr?: string | undefined;
    readonly alreadyDecodedRfc2047?: boolean | undefined;
    readonly toAddr: string;
    /** As `replyAddresses` gives it. */
    readonly replyTo?: string | undefined;
    readonly subject: string;
    readonly body: string;
    readonly receivedAt?: number | undefined;
    /** When the mail reached the mailbox, where that differs from the date it carries. */
    readonly arrivedAt?: number | undefined;
    readonly externalId?: string | undefined;
    readonly accountId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly messageId?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly references?: string | undefined;
    readonly uid?: number | undefined;
    readonly flags?: readonly string[] | undefined;
    readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
    /** What the mail has attached in the mail account. */
    readonly received?: MailAttachments | undefined;
    /** Whether something of the text is missing that another try can bring. */
    readonly isIncomplete?: boolean | undefined;
    /** Where the mail belongs; the inbox unless the mailbox says otherwise. */
    readonly folder?: EmailFolder | undefined;
    /** It came in since the mailbox was connected. */
    readonly isNews?: boolean | undefined;
  }, text: HeldText): string {
    const folder = input.folder ?? 'inbox';
    const isReceived = folder === 'inbox' || folder === 'archive';
    const id = `mail_${randomUUID().slice(0, 10)}`;
    // Capture RAW pre-RFC-2047 From: header for canonical sender extraction (prevents RFC 2047 spoofing & double-decoding)
    const rawFromForTriage = sanitizeInboundHeader(input.rawFromAddr ?? input.fromAddr);
    const fromAddr = input.alreadyDecodedRfc2047 ? sanitizeInboundHeader(input.fromAddr) : formatDecodedAddressHeader(input.fromAddr);
    const toAddr = input.alreadyDecodedRfc2047 ? sanitizeInboundHeader(input.toAddr) : formatDecodedAddressHeader(input.toAddr);
    const subject = sanitizeInboundHeader(input.alreadyDecodedRfc2047 ? input.subject : decodeRfc2047(input.subject)) || '(no subject)';
    const messageId = input.messageId !== undefined
      ? (sanitizeInboundHeader(input.messageId) || undefined)
      : undefined;
    const inReplyTo = input.inReplyTo !== undefined
      ? (sanitizeInboundHeader(input.inReplyTo) || undefined)
      : undefined;
    const references = input.references !== undefined
      ? (sanitizeInboundHeader(input.references) || undefined)
      : undefined;
    const files = input.attachments?.map(readAttachment) ?? [];
    const receivedAt = input.receivedAt ?? Date.now();
    const externalKey = input.externalId ? externalMailId(input.externalId) : undefined;
    if (externalKey && this.isStored(externalKey)) return externalKey;
    const finalId = externalKey ?? id;
    const acctScope = input.accountId ?? 'default';
    const derivedThreadId = input.threadId ?? threadOfMail(this.db, acctScope, { id: finalId, subject, inReplyTo });
    const missesSomething = input.received === 'not known' || input.isIncomplete === true;
    const isNews = input.isNews === true && folder === 'inbox';
    /** Nobody knows yet which mail it is. */
    const isUnsent = input.isIncomplete === true && fromAddr === UNKNOWN_SENDER && messageId === undefined;

    this.db.transaction(() => {
      this.db.query(
        `INSERT OR IGNORE INTO mod_emails
         (id, folder, from_addr, to_addr, subject, body, text_rest, received_at, account_id, thread_id, message_id, in_reply_to, references_hdr, uid, flags_json, triage_status, refusals, ask_at, reply_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        finalId,
        folder,
        fromAddr,
        toAddr,
        subject,
        text.body,
        text.rest,
        receivedAt,
        input.accountId ?? 'default',
        derivedThreadId,
        messageId ?? null,
        inReplyTo ?? null,
        references ?? null,
        input.uid ?? null,
        input.flags ? JSON.stringify(input.flags) : null,
        isReceived ? isUnsent && isNews ? UNSENT_NEWS : 'new' : null,
        missesSomething ? 0 : null,
        missesSomething ? 0 : null,
        input.replyTo ?? null,
      );
      if (messageId && !input.threadId) fetchAnswersInto(this.db, derivedThreadId, acctScope, messageId);
      for (const file of files) this.addFile(finalId, file);
      if (input.received !== undefined && input.received !== 'not known') keepReceivedAttachments(this.db, finalId, input.received);
    })();

    if (isReceived && !isUnsent) {
      this.hasCome({
        emailId: finalId, accountId: acctScope, fromAddr, rawFromAddr: rawFromForTriage, subject, receivedAt,
        ...(input.arrivedAt !== undefined ? { arrivedAt: input.arrivedAt } : {}),
        ...(messageId ? { messageId } : {}),
      }, text.body, isNews);
    }
    return finalId;
  }

  /** Called once for each mail that was received, as soon as it is known who sent it. */
  private hasCome(mail: MailToCompare, text: string, isNews: boolean): void {
    this.triage(mail);
    if (!isNews) return;
    const { emailId: id, accountId, fromAddr, subject, receivedAt, arrivedAt, messageId } = mail;
    this.transport?.onMailCameIn?.({ id, accountId, fromAddr, subject, text, receivedAt, arrivedAt, ...(messageId ? { messageId } : {}) });
  }

  /** The mail server did not send a mail when it came in, and has sent it now. */
  private readonly hasComeLater = (id: string, { rawFrom, arrivedAt }: ImapHead): void => {
    const row = this.rowOf(id);
    if (!row) return;
    const { accountId = 'default', fromAddr, subject, receivedAt, messageId, triageStatus } = this.headOfRow(row);
    this.db.query("UPDATE mod_emails SET triage_status = 'new' WHERE id = ?").run(id);
    this.hasCome({
      emailId: id, accountId, fromAddr, rawFromAddr: rawFrom, subject, receivedAt,
      ...(arrivedAt !== undefined ? { arrivedAt } : {}),
      ...(messageId ? { messageId } : {}),
    }, row.body, triageStatus === UNSENT_NEWS);
  };

  /** Compares a mail that is stored with those that are waited for, and tells of it when it is one of them. */
  private triage(mail: MailToCompare): void {
    const { matchedExpectationIds } = this.supervisor.triagePersistedInbound(mail);
    if (matchedExpectationIds.length > 0) this.db.query("UPDATE mod_emails SET triage_status = 'matched' WHERE id = ?").run(mail.emailId);
  }

  /** What another machine of the group waits for is known here now. It can have come in before that. */
  lookForAwaited(ids: readonly string[]): void {
    this.mailsChanged();
    const since = this.supervisor.listExpectations().filter(({ id }) => ids.includes(id)).map(({ createdAt }) => createdAt);
    if (since.length === 0) return;
    const mails = this.db.query<Omit<MailToCompare, 'messageId'> & { readonly messageId: string | null }, [number]>(
      `SELECT id AS emailId, COALESCE(account_id, 'default') AS accountId, from_addr AS fromAddr, subject, received_at AS receivedAt, message_id AS messageId
       FROM mod_emails WHERE folder IN ('inbox', 'archive') AND received_at >= ? ORDER BY received_at`,
    ).all(Math.min(...since));
    for (const { messageId, ...mail } of mails) this.triage({ ...mail, ...(messageId === null ? {} : { messageId }) });
  }

  private isStored(id: string): boolean {
    return this.db.query<{ x: number }, [string]>('SELECT 1 AS x FROM mod_emails WHERE id = ?').get(id) !== null
      || this.returnedMails.mailOf(id) !== undefined;
  }

  /** The accounts under which mails of this one can be stored: itself, and those its mailbox was connected as before. */
  private namesOf(accountId: string): readonly string[] {
    const account = this.accounts.getAccount(accountId);
    return account ? [accountId, ...otherNames(this.db, account).earlier] : [accountId];
  }

  /**
   * Gives what a fetched mail is known as here, made with the account it was stored under first. `messageId` tells
   * mails apart whose number is not theirs alone. When a mail came from an account that was removed, the mailbox is the
   * same, and this account gets all its mails.
   */
  private namesOfMails(account: EmailAccountRecord): (externalId: (name: string) => string, messageId?: string) => string {
    const { earlier, possible } = otherNames(this.db, account);
    const names = [account.id, ...earlier];
    let others = possible;
    const isIt = (id: string, messageId: string | undefined, isSure: boolean): boolean => {
      const stored = this.db.query<{ messageId: string | null }, [string, string]>(
        'SELECT message_id AS messageId FROM mod_emails WHERE id IN (?, ?)',
      ).get(externalMailId(id), sentMailId(id));
      if (!stored || messageId === undefined) return stored !== null;
      return !isOtherMail(stored.messageId, messageId) && (isSure || (stored.messageId !== null && messageId !== ''));
    };
    return (externalId, messageId) => {
      if (names.length === 1 && others.length === 0) return externalId(account.id);
      const known = names.find((name) => isIt(externalId(name), name === account.id ? undefined : messageId, true));
      if (known !== undefined) return externalId(known);
      const former = others.find((name) => isIt(externalId(name), messageId, false));
      if (former === undefined) return externalId(account.id);
      takeOverMails(this.db, former, account.id);
      this.longTexts.clear();
      this.mailsChanged();
      others = others.filter((name) => name !== former);
      names.push(former);
      return externalId(former);
    };
  }

  /** The date of the oldest mail fetched for an account, as an ISO time. */
  private oldestFetchedAt(accountId: string): string | undefined {
    const at = this.db.query<{ at: number | null }, [string]>(
      "SELECT MIN(received_at) AS at FROM mod_emails WHERE account_id = ? AND id LIKE 'ext\\_%' ESCAPE '\\'",
    ).get(accountId)?.at;
    return at ? new Date(at).toISOString() : undefined;
  }

  private rowOf(id: string): MailRow | null {
    return this.db.query<MailRow, [string]>('SELECT * FROM mod_emails WHERE id = ?').get(this.returnedMails.mailOf(id) ?? id);
  }

  private headOf(id: string): MailHead | null {
    const row = this.rowOf(id);
    return row ? this.headOfRow(row) : null;
  }

  private draftOf(id: string): MailHead | undefined {
    const mail = this.headOf(id);
    return mail?.folder === 'drafts' ? mail : undefined;
  }

  private async wholeMail(id: string): Promise<EmailMessageRecord | null> {
    const row = this.rowOf(id);
    return row ? { ...this.headOfRow(row), body: await this.longTexts.read(row) } : null;
  }

  private addFile(emailId: string, file: OutgoingFile): void {
    const id = newFileId();
    this.keptFiles.add(id, file.read(0, file.sizeBytes));
    this.listFile(emailId, { ...file, id });
  }

  /** Lists a file with a mail, which takes it from its draft where it was there before. Its bytes are among the kept files. */
  private listFile(emailId: string, { id, filename, contentType, sizeBytes, copyOf }: FileOfMail): ListedAttachment {
    const createdAt = Date.now();
    this.db.query(
      `INSERT INTO mod_email_attachments (id, email_id, filename, content_type, size_bytes, content_base64, created_at, copy_of)
       VALUES (?, ?, ?, ?, ?, '', ?, ?) ON CONFLICT(id) DO UPDATE SET email_id = excluded.email_id`,
    ).run(id, emailId, filename, contentType, sizeBytes, createdAt, copyOf ?? null);
    return { id, emailId, filename, contentType, sizeBytes, createdAt };
  }

  /** Adds a piece of a file that is to go with a mail. With the first one it is told when the mail service of the account does not take one of its size. */
  async addFilePiece(piece: FilePiece, accountId?: string): Promise<ArrivedPart> {
    if (piece.offset === 0) {
      assertTaken(accountId !== undefined
        ? this.accounts.getAccount(accountId)?.provider
        : (await this.lookupDetailedAsync(GMAIL_KEY, true)).present ? 'gmail-oauth' : undefined, piece);
    }
    return this.addedFiles.addPiece(piece);
  }

  /** The name and the size of a file that is in a mail. */
  fileInMail(id: string): FoundFile | undefined {
    const row = this.findAttachment(id);
    return row && row.emailId !== NO_MAIL ? { name: row.filename, sizeBytes: row.sizeBytes } : undefined;
  }

  /** Those of `others` that came with the same mail as this file. */
  filesOfSameMail(id: string, others: readonly string[]): readonly string[] {
    if (others.length === 0) return [];
    return this.db.query<{ id: string }, [string, string]>(
      `SELECT id FROM mod_email_attachments
       WHERE email_id = (SELECT email_id FROM mod_email_attachments WHERE id = ? AND email_id <> '${NO_MAIL}')
         AND id IN (SELECT value FROM json_each(?))`,
    ).all(id, JSON.stringify(others)).map((file) => file.id);
  }

  /**
   * Files that a mail takes along, held until they are let go. One that only waits for a mail, or is in the draft this mail
   * goes on with, is given to it by `listFile`; of any other it gets a copy, which is `written` in the meantime.
   */
  private async takeFiles(
    wanted: readonly (NamedFile | FileElsewhere)[],
    { draftId, signal, others = [] }: { readonly draftId?: string | undefined; readonly signal?: AbortSignal | undefined; readonly others?: readonly OutgoingFile[] | undefined },
  ): Promise<{ readonly files: readonly FileOfMail[]; readonly written: Promise<void>; readonly letGo: () => void }> {
    const { named, brought } = await this.addedFiles.bring(wanted, signal);
    const files: FileOfMail[] = [];
    const copies: FileOfMail[] = [];
    const held: Array<{ readonly letGo: () => void }> = [];
    const letGo = (): void => {
      for (const holding of held) holding.letGo();
      if (brought.length > 0) this.addedFiles.drop(brought);
    };
    const copy = (file: OutgoingFile, copyOf?: string): void => {
      const copied = { ...file, id: newFileId(), copyOf };
      files.push(copied);
      copies.push(copied);
    };
    try {
      for (const wantedFile of new Map(named.map((file) => [file.id, file])).values()) {
        const row = this.fileOrCopy(wantedFile.id);
        if (!row) throw notHere(wantedFile);
        const { id } = row;
        if (row.emailId === NO_MAIL && this.keptFiles.sizeOf(id) < row.sizeBytes) throw new Error(`Only a part of "${wantedFile.name}" is here. Add it again.`);
        if (!isKeptHere(row)) {
          copy(outgoingFile({ ...row, ...inMemory(await this.attachmentBytes(row, Infinity, signal)) }), row.copyOf ?? id);
          continue;
        }
        const isFree = (row.emailId === NO_MAIL || row.emailId === draftId) && !this.keptFiles.isHeld(id);
        held.push(this.keptFiles.hold([id]));
        const file = outgoingFile({ ...row, ...this.keptFiles.contentOf(id, row.sizeBytes) });
        if (isFree) files.push({ ...file, id });
        else copy(file, row.copyOf ?? id);
      }
      for (const file of others) copy(file);
    } catch (err) {
      letGo();
      throw err;
    }
    const kept = this.keptFiles.keep(copies);
    held.push(kept);
    return { files, written: kept.written, letGo };
  }

  private filesOf(emailId: string): readonly NamedFile[] {
    return (attachmentsOfMails(this.db, [emailId]).get(emailId) ?? []).map(({ id, filename }) => ({ id, name: filename }));
  }

  /** The files of a draft before it leaves its account. What it has attached there is asked for now when that is not known yet. */
  private async filesOfDraft({ id, accountId = 'default' }: MailHead, signal: AbortSignal | undefined): Promise<readonly NamedFile[]> {
    await this.completeMail(id, signal, true);
    signal?.throwIfAborted();
    const account = this.accounts.getAccount(accountId);
    if (account && waitingMail(this.db, id)?.isKnown === false) {
      throw new Error(`What this draft has attached in ${account.label} could not be read yet. Try again later.`);
    }
    return this.filesOf(id);
  }

  /** The files of a draft as the sender has it before them. What was changed in it since then doesn't go out with this mail. */
  private async filesBeforeSender(
    draft: MailHead,
    { draftSavedAt, draftFiles }: Pick<OutgoingMail, 'draftSavedAt' | 'draftFiles'>,
    signal: AbortSignal | undefined,
  ): Promise<readonly NamedFile[]> {
    if (draftSavedAt === undefined || draftFiles === undefined) return this.filesOfDraft(draft, signal);
    const isAsBefore = (): boolean => this.headOf(draft.id)?.receivedAt === draftSavedAt;
    if (!isAsBefore()) return draftFiles;
    const files = await this.filesOfDraft(draft, signal);
    return isAsBefore() ? files : draftFiles;
  }

  listEmailAttachments(emailId: string, sessionId?: string): ListedAttachment[] {
    const normalizedSessionId = normalizeEmailSessionId(sessionId);
    const attachments = attachmentsOfMails(this.db, [emailId]).get(emailId) ?? [];
    if (normalizedSessionId && attachments.length > 0 && this.isVerifiedSession(normalizedSessionId)) {
      const parent = this.db.query<{ folder: string; from_addr: string }, [string]>(
        'SELECT folder, from_addr FROM mod_emails WHERE id = ?',
      ).get(emailId);
      if (!parent || isForeignMail({ id: emailId, folder: parent.folder })) {
        const source = parent?.from_addr || `email:${emailId}`;
        const filenames = attachments.map((a) => a.filename).join('\n');
        this.exposure?.record(normalizedSessionId, 'email', source);
        this.transport?.taintLedger?.recordRead(normalizedSessionId, 'email', source, filenames);
      }
    }
    return attachments;
  }

  private findAttachment(id: string): AttachmentRow | null {
    return this.db.query<AttachmentRow, [string]>(
      `SELECT id, email_id AS emailId, filename, content_type AS contentType, size_bytes AS sizeBytes, created_at AS createdAt,
         content_base64 AS contentBase64, remote_place AS remotePlace, copy_of AS copyOf
       FROM mod_email_attachments WHERE id = ?`,
    ).get(id);
  }

  /** A file, or a copy of it when it is gone itself, as after a draft was sent. */
  private fileOrCopy(id: string): AttachmentRow | null {
    return this.findAttachment(id)
      ?? this.findAttachment(this.db.query<{ id: string }, [string]>('SELECT id FROM mod_email_attachments WHERE copy_of = ? LIMIT 1').get(id)?.id ?? '');
  }

  private attachmentRow(attachmentId: string): AttachmentRow {
    const row = this.findAttachment(attachmentId);
    if (!row) throw new Error('This file is not here.');
    return row;
  }

  /** The mailbox on an IMAP server that the mails of an account come from. */
  private async imapMailboxOf(accountId: string): Promise<ImapSource | undefined> {
    const sockets = { dnsLookupFn: this.transport?.dnsLookupFn, socketFactory: this.transport?.imapSocketFactory };
    const hadNumberIn = (names: readonly string[]) => (mailId: string, numbering: number, uid: number): boolean => (
      names.map((name) => externalMailId(`imap:${name}:${numbering}:${uid}`))
        .some((id) => id === mailId || this.returnedMails.mailOf(id) === mailId)
    );
    if (accountId === 'default') {
      const configured = await this.resolveDefaultImapConfigAsync();
      return configured ? { mailbox: { ...configured, ...sockets }, hadNumber: hadNumberIn(namesInMails(configured)) } : undefined;
    }
    const account = this.accounts.getAccount(accountId);
    if (account?.provider !== 'imap-smtp' || !account.imapHost) return undefined;
    const creds = await this.accounts.readCredentialsAsync(accountId);
    if (!creds?.username || !creds.password) return undefined;
    return {
      mailbox: { host: account.imapHost, port: account.imapPort ?? 993, user: creds.username, pass: creds.password, ...sockets },
      hadNumber: hadNumberIn(this.namesOf(accountId)),
    };
  }

  private async apiRequestOf(accountId: string, provider: 'gmail-oauth' | 'msgraph-oauth', signal: AbortSignal): Promise<AccountRequest | undefined> {
    if (accountId === 'default') return provider === 'gmail-oauth' ? this.configuredGmail() : undefined;
    if (this.accounts.getAccount(accountId)?.provider !== provider) return undefined;
    return this.accounts.accountRequest(accountId, provider, signal);
  }

  /** Get a file out of the mail account that its mail came from. */
  private async fetchAttachment(row: AttachmentRow, place: AttachmentPlace, signal: AbortSignal): Promise<Buffer> {
    if (place.in === 'outlook' && place.link !== undefined) {
      throw new Error(`"${row.filename}" is not in the mail but kept online${place.link ? `: ${place.link}` : '. Open the mail in Outlook to follow the link to it.'}`);
    }
    const mail = this.db.query<{ accountId: string | null; uid: number | null; messageId: string | null }, [string]>(
      'SELECT account_id AS accountId, uid, message_id AS messageId FROM mod_emails WHERE id = ?',
    ).get(row.emailId);
    const accountId = mail?.accountId ?? 'default';
    const messageId = mail?.messageId ?? null;
    const notConnected = (): Error => new Error(`"${row.filename}" cannot be fetched: the email account of this mail is not connected any more.`);
    const load = async (): Promise<Buffer | undefined> => {
      if (place.in === 'imap') {
        const source = await this.imapMailboxOf(accountId);
        if (!source) throw notConnected();
        const uid = mail?.uid ?? 0;
        return fetchImapFile({ ...source.mailbox, signal }, {
          uid,
          messageId,
          isNumberedBy: (numbering) => source.hadNumber(row.emailId, numbering, uid),
        }, place);
      }
      const request = await this.apiRequestOf(accountId, place.in === 'gmail' ? 'gmail-oauth' : 'msgraph-oauth', signal);
      if (!request) throw notConnected();
      if (place.in === 'gmail') return fetchGmailFile(mailApi('Gmail', request, signal), place);
      return fetchOutlookFile(mailApi('Outlook', request, signal), { place, filename: row.filename, messageId });
    };
    const bytes = await load();
    if (!bytes) throw new Error(`"${row.filename}" is not in the email account any more.`);
    return bytes;
  }

  /** The file itself: as it is stored here, or fetched from the mail account to be sent on up to `end`. */
  private async attachmentBytes(row: AttachmentRow, end: number, signal?: AbortSignal): Promise<Buffer> {
    if (isKeptHere(row)) return this.keptFiles.readWhole(row.id, row.sizeBytes);
    if (row.remotePlace === null) return Buffer.from(row.contentBase64, 'base64');
    let bytes = this.openedFiles.get(row.id)?.bytes;
    if (!bytes) {
      const place = JSON.parse(row.remotePlace) as AttachmentPlace;
      bytes = await runSingleFlight(
        this.openingFiles,
        row.id,
        (shared) => this.fetchAttachment(row, place, AbortSignal.any([this.disposeController.signal, shared])),
        signal,
      );
      if (this.disposed) throw new Error(SWITCHED_OFF);
      // The size in the list came from the mail account, which counts some files larger than they are.
      if (bytes.length !== row.sizeBytes) this.db.query('UPDATE mod_email_attachments SET size_bytes = ? WHERE id = ?').run(bytes.length, row.id);
    }
    this.keepOpened(row.id, bytes, end >= bytes.length);
    return bytes;
  }

  private keepOpened(id: string, bytes: Buffer, isSentWhole: boolean): void {
    for (const [other, file] of this.openedFiles) if (other === id || (isSentWhole && file.isSentWhole)) this.forgetOpened(other);
    const timer = setTimeout(() => this.forgetOpened(id), KEEP_OPENED_MS);
    unrefTimer(timer);
    this.openedFiles.set(id, { bytes, isSentWhole, timer });
  }

  private forgetOpened(id: string): void {
    clearTimeout(this.openedFiles.get(id)?.timer);
    this.openedFiles.delete(id);
  }

  /** Opening a file from a mail marks the session as externally exposed, with as much of the file as can be compared. */
  private recordOpened(sessionId: string | undefined, row: AttachmentRow, read: (from: number, to: number) => Buffer): void {
    const reader = normalizeEmailSessionId(sessionId);
    if (!reader || !this.isVerifiedSession(reader)) return;
    // One more than is compared, which tells that there are more.
    const bytes = read(0, MAX_COMPARED_BYTES + 1);
    const type = row.contentType.trim().toLowerCase().split(';')[0] ?? '';
    const isTextual = /^text\/|^application\/(?:json|xml|(?:x-)?javascript)$|\+(?:xml|json)$/.test(type)
      || /\.(?:csv|md|markdown|txt|json|xml|html?|ya?ml|log|ics|tsv)$/i.test(row.filename.trim());
    let end = Math.min(bytes.length, MAX_COMPARED_BYTES);
    // Not in the middle of a character of up to four bytes
    while (end < bytes.length && end > MAX_COMPARED_BYTES - 3 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
    const text = isTextual ? fileText(bytes.subarray(0, end), row.contentType)?.trim() : undefined;
    // What is not read as text, or not to its end, counts as not known.
    const isPartial = bytes.length > 0 && (!isTextual || bytes.length > MAX_COMPARED_BYTES || bytes.includes(0) || !isUtf8(bytes));
    const name = row.filename.trim() || 'attachment';
    const source = `attachment:${row.filename}`;
    this.exposure?.record(reader, 'email', source);
    this.transport?.taintLedger?.recordRead(reader, 'email', source, text ? `${name}\n${text}` : name, { isPartial });
  }

  /** An attachment with its file; a very large one comes in pieces, each from its `offset` on. */
  async getAttachment(attachmentId: string, sessionId?: string, offset = 0, signal?: AbortSignal): Promise<AttachmentPiece> {
    const row = this.attachmentRow(attachmentId);
    const end = offset + FILE_PIECE_BYTES;
    const bytes = isKeptHere(row) ? undefined : await this.attachmentBytes(row, end, signal);
    const read = (from: number, to: number): Buffer => bytes?.subarray(from, to) ?? this.keptFiles.read(row.id, from, to);
    this.recordOpened(sessionId, row, read);
    const { id, emailId, filename, contentType, createdAt } = row;
    const sizeBytes = bytes?.length ?? row.sizeBytes;
    return {
      id, emailId, filename, contentType, createdAt, sizeBytes,
      contentBase64: read(offset, end).toString('base64'),
      ...(end < sizeBytes ? { nextOffset: end } : {}),
    };
  }

  /** The same for a session that works with the file itself. */
  async openAttachment(attachmentId: string, sessionId?: string, signal?: AbortSignal): Promise<ListedAttachment & { readonly bytes: Buffer }> {
    const row = this.attachmentRow(attachmentId);
    const bytes = await this.attachmentBytes(row, Infinity, signal);
    this.recordOpened(sessionId, row, (from, to) => bytes.subarray(from, to));
    const { id, emailId, filename, contentType, createdAt } = row;
    return { id, emailId, filename, contentType, createdAt, sizeBytes: bytes.length, bytes };
  }

  /** What the viewer in the web app asks about a PDF that came with a mail. */
  async aboutPdf(attachmentId: string, question: PdfQuestion, signal?: AbortSignal): Promise<object> {
    const row = this.attachmentRow(attachmentId);
    if (!this.transport?.pdfAnswer) throw new Error('The pages of a PDF cannot be drawn here.');
    return this.transport.pdfAnswer(row.id, () => this.attachmentBytes(row, Infinity, signal), question, signal);
  }

  /** One page of a picture that came with a mail, for a browser that does not show its kind. */
  async pictureToShow(attachmentId: string, page: number): Promise<object> {
    const row = this.attachmentRow(attachmentId);
    if (!this.transport?.pictureAnswer) throw new Error('This kind of picture cannot be read here.');
    return this.transport.pictureAnswer(row.id, () => this.attachmentBytes(row, Infinity), page);
  }

  async getThread(threadId: string, sessionId?: string): Promise<EmailMessageRecord[]> {
    const rows = this.db.query<MailRow, [string]>('SELECT * FROM mod_emails WHERE thread_id = ? ORDER BY received_at ASC').all(threadId);
    const whole: MailRow[] = [];
    for (const row of rows) whole.push(await this.withWholeText(row));
    return this.mailsFor(whole, normalizeEmailSessionId(sessionId));
  }

  /** Stores a draft at once. `text` holds a long one that was written before. */
  saveDraft(input: MailToKeep, text: Omit<HeldText, 'letGo'> = { body: input.body, rest: null }): EmailMessageRecord {
    const id = input.id?.trim() || `draft_${randomUUID().slice(0, 10)}`;
    const hasExplicitFromAddr = input.fromAddr !== undefined;
    const hasExplicitAccountId = input.accountId !== undefined;
    const fromAddr = assertNoHeaderInjection(input.fromAddr ?? 'operator@local.invalid', 'fromAddr');
    const toAddr = assertNoHeaderInjection(input.toAddr, 'toAddr');
    const subject = assertNoHeaderInjection(input.subject, 'subject');
    const answered = input.repliesTo === undefined ? undefined : referenceTo(this.answeredMail(input.repliesTo));
    const givenInReplyTo = input.inReplyTo ?? answered?.inReplyTo;
    const givenReferences = input.references ?? answered?.references.join(' ');
    const inReplyTo = givenInReplyTo !== undefined
      ? (assertNoHeaderInjection(givenInReplyTo, 'inReplyTo') || undefined)
      : undefined;
    const references = givenReferences !== undefined
      ? (assertNoHeaderInjection(givenReferences, 'references') || undefined)
      : undefined;
    const now = Date.now();
    const existingRow = this.db.query<{ folder: string }, [string]>('SELECT folder FROM mod_emails WHERE id = ?').get(id);
    if (existingRow && existingRow.folder !== 'drafts') {
      throw new Error(`Refused saving draft over non-draft email "${id}" (folder: "${existingRow.folder}")`);
    }
    // No two versions of a draft have the same time, by which a mail that is sent knows which of them it was
    this.db.query(
      `INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, text_rest, received_at, account_id, in_reply_to, references_hdr, flags_json)
       VALUES (?, 'drafts', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         from_addr = CASE WHEN ? = 1 THEN excluded.from_addr ELSE mod_emails.from_addr END,
         to_addr = excluded.to_addr,
         subject = excluded.subject,
         body = excluded.body,
         text_rest = excluded.text_rest,
         received_at = MAX(excluded.received_at, mod_emails.received_at + 1),
         account_id = CASE WHEN ? = 1 THEN excluded.account_id ELSE mod_emails.account_id END,
         came_from = COALESCE(mod_emails.came_from, CASE WHEN ? = 1 AND excluded.account_id <> mod_emails.account_id THEN mod_emails.account_id END),
         in_reply_to = CASE WHEN ? = 1 THEN excluded.in_reply_to ELSE mod_emails.in_reply_to END,
         references_hdr = CASE WHEN ? = 1 THEN excluded.references_hdr ELSE mod_emails.references_hdr END,
         flags_json = excluded.flags_json
       WHERE mod_emails.folder = 'drafts'`,
    ).run(
      id,
      fromAddr,
      toAddr,
      subject,
      text.body,
      text.rest,
      now,
      input.accountId ?? 'default',
      inReplyTo ?? null,
      references ?? null,
      JSON.stringify(['\\Draft']),
      hasExplicitFromAddr ? 1 : 0,
      hasExplicitAccountId ? 1 : 0,
      hasExplicitAccountId && isDraftOfGmail(id) ? 1 : 0,
      givenInReplyTo !== undefined ? 1 : 0,
      givenInReplyTo !== undefined || givenReferences !== undefined ? 1 : 0,
    );
    this.mailsChanged();
    return { ...this.headOf(id)!, body: input.body };
  }

  /** Sync a stored local draft to the remote IMAP server's `\Drafts` folder via RFC 3501 `APPEND`, in place of its copy there. */
  syncDraftToImap(draftId: string, accountId?: string): Promise<SyncedDraft> {
    return this.draftCopies.inTurn(draftId, () => this.putDraftThere(draftId, accountId));
  }

  private async putDraftThere(draftId: string, accountId: string | undefined): Promise<SyncedDraft> {
    const draft = await this.wholeMail(draftId);
    if (!draft || draft.folder !== 'drafts') {
      throw new Error('This draft is not in Drafts.');
    }
    const targetAccountId = accountId?.trim() || (draft.accountId && draft.accountId !== 'default' ? draft.accountId : undefined);
    let host: string;
    let port: number;
    let user: string;
    let pass: string;
    let resolvedAccountId: string;

    if (targetAccountId) {
      const account = this.accounts.getAccount(targetAccountId);
      if (!account) throw new Error('This mailbox is not connected.');
      if (account.provider !== 'imap-smtp') {
        throw new Error(`IMAP draft sync requires an imap-smtp account (got "${account.provider}")`);
      }
      const creds = await this.accounts.readCredentialsAsync(targetAccountId);
      if (!account.imapHost || !creds?.username || !creds.password) {
        throw signInMissing(account);
      }
      host = account.imapHost;
      port = account.imapPort ?? 993;
      user = creds.username;
      pass = creds.password;
      resolvedAccountId = targetAccountId;
    } else {
      const defaultImap = await this.resolveDefaultImapConfigAsync();
      if (!defaultImap) throw new Error('No mailbox is connected that could keep the draft. Connect one first.');
      this.settingsMailboxIs(nameOfImap(defaultImap));
      host = defaultImap.host;
      port = defaultImap.port;
      user = defaultImap.user;
      pass = defaultImap.pass;
      resolvedAccountId = 'default';
    }

    const { signal } = this.disposeController;
    const { files, letGo } = await this.takeFiles(this.filesOf(draft.id), { draftId: draft.id, signal });
    try {
      const names = this.namesOf(resolvedAccountId);
      const writtenAt = Math.floor(Date.now() / 1000) * 1000;
      const mail = await composedOf(draft, files, signal, { date: new Date(writtenAt) });
      return await withDrafts({
        host,
        port,
        user,
        pass,
        dnsLookupFn: this.transport?.dnsLookupFn,
        socketFactory: this.transport?.imapSocketFactory,
        signal,
      }, async (drafts) => {
        const mailbox = await drafts.folder();
        const copy = { mailbox, messageId: mail.messageId, writtenAt, draftId, accountId: resolvedAccountId };
        this.draftCopies.begin(copy);
        this.draftCopies.arrived({ ...copy, number: await drafts.put(mailbox, mail) }, names);
        // The draft is in the mailbox, whatever becomes of the copy before it
        const problem = await this.draftCopies.settle(drafts, draftId, names)
          .then(() => undefined, (err: unknown) => (err instanceof Error ? err.message : String(err)));
        return { draftId, accountId: resolvedAccountId, mailbox, appended: true, ...(problem !== undefined ? { earlierCopyStaysBecause: problem } : {}) };
      });
    } finally {
      letGo();
    }
  }

  /** Save a draft locally and, when an IMAP account is configured, automatically sync it to the remote `\Drafts` folder. */
  async saveDraftAndSync(input: MailWithFilesToKeep): Promise<SavedDraft> {
    // Stores with the answered mail what is still to be known about its conversation
    if (input.repliesTo !== undefined) await this.askForThread(this.answeredMail(input.repliesTo));
    let had = input.draftFiles;
    for (;;) {
      const now = input.id === undefined ? null : this.headOf(input.id);
      const draft = now?.folder === 'drafts' ? now : undefined;
      if (draft) had ??= this.filesOf(draft.id);
      const wasThere = input.draftSavedAt !== undefined || had !== undefined;
      const saved = input.id === undefined || (draft ? !await this.isAnotherByNow(draft, input, had ?? []) : !wasThere)
        ? await this.saveInPlace(input, now)
        : await this.saveAsAnother(input, now, had ?? []);
      // While its files were brought here, the draft can have been changed, sent or deleted
      if (saved) return this.syncSaved(saved, input);
    }
  }

  /** Whether a draft was saved anew since the version that is gone on with, and says something else by now than what is to be saved. */
  private async isAnotherByNow(
    draft: MailHead,
    { toAddr, subject, body, inReplyTo = draft.inReplyTo, accountId, draftSavedAt, files = [], takenOff = [] }: MailWithFilesToKeep,
    had: readonly NamedFile[],
  ): Promise<boolean> {
    if (draftSavedAt === undefined || draft.receivedAt === draftSavedAt) return false;
    if (accountId !== undefined && accountId !== (draft.accountId ?? 'default')) return true;
    const fileIds = new Set([...had, ...files].map((file) => file.id).filter((id) => !takenOff.includes(id)));
    return await lookOfDraft({ toAddr, subject, body, inReplyTo }, [...fileIds]) !== await this.lookNow(draft.id);
  }

  /** The `lookOfDraft` of a draft as it is stored now. */
  private async lookNow(id: string): Promise<string | undefined> {
    const fileIds = this.filesOf(id).map((file) => file.id);
    const draft = await this.wholeMail(id);
    return draft ? lookOfDraft(draft, fileIds) : undefined;
  }

  /** Stores a new draft, or `before` as it is now. Undefined when that isn't as it was any more. */
  private async saveInPlace(input: MailWithFilesToKeep, before: MailHead | null): Promise<SavedDraft | undefined> {
    const { accountId, files = [], takenOff = [] } = input;
    if (before && accountId !== undefined && accountId !== (before.accountId ?? 'default')) {
      const all = await this.filesOfDraft(before, this.disposeController.signal);
      await this.bringFiles(all.map((file) => file.id).filter((id) => !takenOff.includes(id)));
    }
    const stays = before ? this.filesOf(before.id).map((file) => file.id).filter((id) => !takenOff.includes(id)) : [];
    const address = accountId === undefined && before ? undefined : await this.addressOf(accountId);
    return this.saveWithFiles({ ...input, fromAddr: input.fromAddr ?? address }, before, files.filter((file) => !stays.includes(file.id)));
  }

  /** Stores what goes on with a draft as one of its own. `before`: what is there now under the id of that draft. */
  private async saveAsAnother(input: MailWithFilesToKeep, before: MailHead | null, had: readonly NamedFile[]): Promise<SavedDraft | undefined> {
    const { files = [], takenOff = [], accountId = before?.accountId } = input;
    const wanted = had.filter((file) => !takenOff.includes(file.id));
    const here = wanted.filter((file) => this.fileOrCopy(file.id) !== null);
    const filesGone = wanted.filter((file) => !here.includes(file)).map((file) => file.name);
    const saved = await this.saveWithFiles({
      ...input,
      id: undefined,
      accountId,
      fromAddr: input.fromAddr ?? await this.addressOf(accountId),
      ...(before && input.repliesTo === undefined && input.inReplyTo === undefined ? { inReplyTo: before.inReplyTo, references: before.references } : {}),
    }, before, [...here, ...files]);
    return saved && {
      ...saved,
      ...(before?.folder === 'drafts' ? { draftStays: true as const } : {}),
      ...(filesGone.length > 0 ? { filesGone } : {}),
    };
  }

  /**
   * Makes what was typed into a draft or an answer a draft of its own once that draft or the answered mail is gone, and nobody
   * can get to it there any more. Two windows that have the same text get one draft.
   */
  keepTyped(typed: TypedMail): Promise<KeptTypedMail> {
    return runSingleFlight(this.keepingTyped, JSON.stringify(typed), () => this.makeDraftOf(typed));
  }

  private async makeDraftOf(typed: TypedMail): Promise<KeptTypedMail> {
    const { id, repliesTo, draftFiles = [], files = [] } = typed;
    const had = [...draftFiles, ...files];
    for (;;) {
      const now = this.headOf(id ?? repliesTo ?? '');
      if (now && (id === undefined || now.folder === 'drafts')) return {};
      const folder = await this.folderOfSame(typed, had);
      if (folder) return folder === 'sent' ? { isSent: true } : { isSaved: true };
      const isConnected = this.accounts.getAccount(typed.accountId ?? '') !== null;
      try {
        const saved = await this.saveAsAnother(
          { ...typed, id: undefined, repliesTo: undefined, files: [], accountId: isConnected ? typed.accountId : 'default' }, now, had,
        );
        if (saved) return { isSaved: true, ...(saved.filesGone ? { filesGone: saved.filesGone } : {}) };
      } catch (err) {
        return { notSavedBecause: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  /** Where there is a mail that was sent or saved later than the draft and says the same, with the same files. */
  private async folderOfSame(
    { toAddr, subject, body, draftSavedAt = 0, takenOff = [] }: TypedMail, had: readonly NamedFile[],
  ): Promise<string | undefined> {
    const fileIds = had.map((file) => file.id).filter((id) => !takenOff.includes(id) && this.fileOrCopy(id) !== null);
    const mails = this.db.query<StoredText & { readonly folder: string; readonly to: string }, [string, number, string]>(
      `SELECT folder, to_addr AS "to", body, text_rest FROM mod_emails m
       WHERE folder IN ('drafts', 'sent') AND subject = ? AND received_at >= ? AND NOT EXISTS (
         SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (
           SELECT 1 FROM mod_email_attachments a WHERE a.email_id = m.id AND wanted.value IN (a.id, a.copy_of)
         )
       ) ORDER BY folder DESC`,
    ).all(subject.trim(), draftSavedAt, JSON.stringify(fileIds)).filter(({ folder, to }) => folder === 'sent' || to === toAddr.trim());
    if (mails.length === 0) return undefined;
    const typed = await doInSteps(mailSaysInSteps(toAddr, body));
    for (const { folder, to, ...text } of mails) {
      if (await doInSteps(mailSaysInSteps(to, await this.longTexts.read(text))) === typed) return folder;
    }
    return undefined;
  }

  private async addressOf(accountId: string | undefined): Promise<string | undefined> {
    return this.accounts.getAccount(accountId ?? '')?.emailAddress ?? await this.configuredFromAddress();
  }

  private async saveWithFiles(
    mail: MailToKeep & Pick<MailWithFilesToKeep, 'takenOff'>, before: MailHead | null, files: readonly NamedFile[],
  ): Promise<EmailMessageRecord | undefined> {
    const { takenOff = [] } = mail;
    const taken = await this.takeFiles(files, { signal: this.disposeController.signal });
    let text: HeldText | undefined;
    try {
      await taken.written;
      const held = text = await this.longTexts.keep(mail.body);
      return this.db.transaction(() => {
        const now = before && this.headOf(before.id);
        if (now?.receivedAt !== before?.receivedAt || now?.folder !== before?.folder) return undefined;
        const saved = this.saveDraft(mail, held);
        for (const file of taken.files) this.listFile(saved.id, file);
        if (takenOff.length > 0) this.takeOff(saved.id, takenOff);
        return saved;
      })();
    } finally {
      text?.letGo();
      taken.letGo();
    }
  }

  private async syncSaved(draft: SavedDraft, input: MailWithFilesToKeep): Promise<SavedDraft> {
    const accountId = input.accountId ?? draft.accountId ?? 'default';
    const account = input.syncRemote === false || accountId === 'default' ? null : this.accounts.getAccount(accountId);
    if (account?.provider !== 'imap-smtp' || !account.imapHost) return draft;
    try {
      const { mailbox, earlierCopyStaysBecause } = await this.syncDraftToImap(draft.id, accountId);
      return { ...draft, syncedMailbox: mailbox, ...(earlierCopyStaysBecause !== undefined ? { earlierCopyStaysBecause } : {}) };
    } catch (err) {
      // Whoever is told that saving failed saves again, and has the draft twice
      return { ...draft, notInMailboxBecause: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Takes a mail out of the database. What it leaves goes with `letGoOf` when that is done. */
  private takeOut(id: string, folder: EmailFolder): LeftOfMail | undefined {
    return this.db.transaction(() => {
      if (this.db.query('DELETE FROM mod_emails WHERE id = ? AND folder = ?').run(id, folder).changes === 0) return undefined;
      const files = this.db.query<{ id: string }, [string]>('DELETE FROM mod_email_attachments WHERE email_id = ? RETURNING id').all(id);
      return { files: files.map((file) => file.id), copies: folder === 'drafts' ? this.sentMails.forget(id) : [] };
    })();
  }

  private letGoOf({ files, copies }: LeftOfMail): void {
    this.addedFiles.drop(copies);
    this.clearLeftovers();
    this.forgetFiles(files);
    this.mailsChanged();
  }

  /** The long texts and the files of mails that are gone take a while to delete, and nothing waits for it. */
  private clearLeftovers(): void {
    this.longTexts.clear();
    this.keptFiles.clear();
  }

  private deleteMail(id: string, folder: EmailFolder): boolean {
    const left = this.takeOut(id, folder);
    if (left) this.letGoOf(left);
    return left !== undefined;
  }

  removeAccount(id: string): boolean {
    // Its mails can go to another account of the same mailbox, so they are looked up before.
    const files = this.db.query<{ id: string }, [string]>(
      'SELECT a.id FROM mod_email_attachments a JOIN mod_emails m ON m.id = a.email_id WHERE m.account_id = ?',
    ).all(id);
    const removed = this.accounts.removeAccount(id);
    this.clearLeftovers();
    this.forgetFiles(files.map((file) => file.id));
    return removed;
  }

  deleteDraft(id: string): boolean {
    return this.deleteMail(id, 'drafts');
  }

  /** Takes a draft out that was sent or isn't wanted any more. One that came from Gmail is deleted there too, with `letGoOfDraft`. */
  private takeDraftOut({ id, accountId = 'default', messageId }: MailHead): LeftOfMail | undefined {
    return this.db.transaction(() => {
      if (isDraftOfGmail(id)) this.goneDrafts.add({ id, accountId, cameFrom: this.rowOf(id)?.came_from ?? undefined, messageId });
      return this.takeOut(id, 'drafts');
    })();
  }

  /** Nothing waits for Gmail. */
  private letGoOfDraft(id: string, left: LeftOfMail | undefined): void {
    if (left) this.letGoOf(left);
    if (isDraftOfGmail(id)) this.goneDrafts.deleteThem();
    if (left) this.draftCopies.leave(id);
  }

  /** Deletes a draft, in Gmail as well when it came from there. `stillIn` says that this failed there. */
  async discardDraft(id: string): Promise<{ readonly deleted: boolean; readonly stillIn?: 'Gmail' }> {
    const draft = this.headOf(id);
    const left = draft?.folder === 'drafts' ? this.takeDraftOut(draft) : undefined;
    this.letGoOfDraft(id, left);
    return { deleted: left !== undefined, ...(await this.leftOfDraft(id)) };
  }

  /** Says with `stillIn` that Gmail still has a draft that was sent or deleted here. While Gmail is being asked to delete it, this waits for the answer. */
  async leftOfDraft(id: string): Promise<{ readonly stillIn?: 'Gmail' }> {
    return await this.goneDrafts.isStillInGmail(id) ? { stillIn: 'Gmail' } : {};
  }

  private async deleteDraftInGmail({ id, accountId, cameFrom, messageId }: GoneDraft): Promise<void> {
    const { signal } = this.disposeController;
    const inGmail = this.accounts.listAccounts().filter((account) => account.provider === 'gmail-oauth').map((account) => account.id);
    const others = inGmail.filter((account) => account !== accountId);
    // A mailbox that doesn't answer counts when it can have the draft. Any of them can when nobody knows where it came from
    const isKnown = cameFrom !== undefined || accountId === 'default' || inGmail.includes(accountId);
    const canHaveIt = (asked: string): boolean => !isKnown || asked === accountId || (cameFrom !== undefined && this.namesOf(asked).includes(cameFrom));
    let fault: unknown;
    // It is in another account when it went over to this one before it was sent
    for (const asked of new Set([accountId, ...others, 'default'])) {
      try {
        if (asked !== 'default' && !this.accounts.getAccount(asked)) throw new Error('This mailbox is not connected any more');
        const request = await this.apiRequestOf(asked, 'gmail-oauth', signal);
        const names = this.namesOf(asked);
        const isItsMail = (gmailId: string): boolean => names.some((name) => id === externalMailId(gmailExternalId(name, gmailId)));
        if (request && await deleteGmailDraft(request, { messageId, isItsMail }, signal)) return;
      } catch (err) {
        if (canHaveIt(asked)) fault ??= err;
      }
    }
    if (fault !== undefined) throw fault;
  }

  /** Takes files off a draft. What it has attached in its mail account is known then, and not asked for again. */
  private takeOff(draftId: string, ids: readonly string[]): void {
    const gone = this.db.query<{ id: string }, [string, string]>(
      'DELETE FROM mod_email_attachments WHERE email_id = ? AND id IN (SELECT value FROM json_each(?)) RETURNING id',
    ).all(draftId, JSON.stringify(ids));
    if (gone.length === 0) return;
    this.db.query('UPDATE mod_emails SET refusals = NULL, ask_at = NULL WHERE id = ?').run(draftId);
    this.keptFiles.clear();
    this.forgetFiles(gone.map((file) => file.id));
  }

  /** Before a draft goes over to another account, its files that are still in the old one are brought here. */
  private async bringFiles(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      const row = this.attachmentRow(id);
      if (row.remotePlace === null) continue;
      const bytes = await this.attachmentBytes(row, Infinity);
      const kept = this.keptFiles.keep([{ id: row.id, ...inMemory(bytes) }]);
      try {
        await kept.written;
        this.db.query('UPDATE mod_email_attachments SET remote_place = NULL, size_bytes = ? WHERE id = ?').run(bytes.length, row.id);
      } finally {
        kept.letGo();
      }
    }
  }

  /** The Gmail labels a stored mail has; undefined when they are not known, or it is a draft changed here. */
  private storedGmailLabels(flagsJson: string | null): string[] | undefined {
    if (!flagsJson) return undefined;
    try {
      const flags = JSON.parse(flagsJson) as unknown;
      return Array.isArray(flags) && !flags.includes('\\Draft') ? flags.filter((f): f is string => typeof f === 'string') : undefined;
    } catch {
      return undefined;
    }
  }

  private placeGmailMail(row: { readonly id: string; readonly from_addr: string; readonly to_addr: string }, labels: readonly string[]): void {
    this.db.query('UPDATE mod_emails SET folder = ?, flags_json = ? WHERE id = ?')
      .run(storedGmailFolder(labels, { from: row.from_addr, to: row.to_addr }), JSON.stringify(labels), row.id);
    this.mailsChanged();
  }

  /** Follow what happened in Gmail to mails that are stored here. */
  private applyGmailChanges(changes: readonly GmailMailChange[], externalId: (gmailId: string) => string): void {
    for (const change of changes) {
      const row = this.db.query<{ id: string; from_addr: string; to_addr: string; flags_json: string | null }, [string]>(
        'SELECT id, from_addr, to_addr, flags_json FROM mod_emails WHERE id = ?',
      ).get(externalMailId(externalId(change.id)));
      const labels = this.storedGmailLabels(row?.flags_json ?? null);
      if (!row || !labels) continue;
      if (change.deleted) {
        // Sent, thrown away, or saved anew under another id. Other mail stays here when it is deleted there.
        if (labels.includes('DRAFT')) this.deleteDraft(row.id);
        continue;
      }
      this.placeGmailMail(row, [...new Set([...labels.filter((l) => !change.removed.includes(l)), ...change.added])]);
    }
  }

  /**
   * Put stored Gmail mails into the folders Gmail has them in now: those stored before the labels were kept
   * (4.3.0 and earlier put every mail into the inbox), or the others when Gmail could not say what changed.
   */
  private async alignGmailFolders(input: {
    readonly accountId: string;
    readonly externalId: (gmailId: string) => string;
    readonly request: GmailRequest;
    readonly mails: 'without labels' | 'with labels';
    /** Set where the stored dates of these mails are not their own. */
    readonly ignoreDates?: boolean | undefined;
    /** The address of the mailbox. */
    readonly ownAddress?: string | undefined;
    readonly isStale: () => boolean;
  }): Promise<void> {
    const isFirstLook = input.mails === 'without labels';
    const rows = this.db.query<
      { id: string; folder: string; from_addr: string; to_addr: string; flags_json: string | null; received_at: number },
      [string]
    >(
      `SELECT id, folder, from_addr, to_addr, flags_json, received_at FROM mod_emails
       WHERE account_id = ? AND uid IS NULL AND id LIKE 'ext\\_%' ESCAPE '\\'
         AND flags_json IS ${isFirstLook ? 'NULL' : 'NOT NULL'}`,
    ).all(input.accountId);
    if (rows.length === 0) return;
    const addressIn = (header: string): string => sameForAddress(extractCanonicalEmailAddress(header));
    const own = new Set([addressIn(input.ownAddress ?? '')]);
    const after = input.ignoreDates
      ? undefined
      : rows.reduce((min, r) => Math.min(min, r.received_at), Number.MAX_SAFE_INTEGER) - 24 * 3600_000;
    const labels = ['INBOX', 'SENT', 'DRAFT'] as const;
    const lists = await Promise.all(labels.map((label) => listGmailIds(input.request, label, after)));
    if (input.isStale()) return;
    const found = new Map<string, string[]>();
    lists.forEach((list, i) => {
      for (const gmailId of list) {
        const id = externalMailId(input.externalId(gmailId));
        const known = found.get(id);
        if (known) known.push(labels[i]!);
        else found.set(id, [labels[i]!]);
      }
    });
    // The person can write under more than one address
    for (const row of rows) {
      if (found.get(row.id)?.some((label) => label !== 'INBOX')) own.add(addressIn(row.from_addr));
    }
    own.delete('');
    const isOwn = (row: { readonly from_addr: string }): boolean => own.has(addressIn(row.from_addr));
    this.db.transaction(() => {
      for (const row of rows) {
        const before = this.storedGmailLabels(row.flags_json);
        if (!isFirstLook && !before) continue;
        const now = found.get(row.id);
        if (now) {
          this.placeGmailMail(row, now);
        } else if (row.folder === 'sent') {
          continue;
        } else if (before?.includes('DRAFT')) {
          if (isOwn(row)) this.deleteDraft(row.id);
        } else if (isFirstLook && isOwn(row)) {
          // Gmail stores a draft anew at each change and forgets the version before, which 4.3.0 kept as a mail.
          this.db.query("UPDATE mod_emails SET folder = 'drafts', flags_json = ? WHERE id = ?").run(JSON.stringify(['\\Draft']), row.id);
          this.mailsChanged();
        } else {
          this.placeGmailMail(row, []);
        }
      }
    })();
  }

  async syncAccount(
    accountId: string,
    limit = 20,
    signal?: AbortSignal,
  ): Promise<{ readonly synced: number; readonly provider: EmailAccountProvider; readonly goesOn?: boolean | undefined }> {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    const gen = this.accounts.getAccountGeneration(accountId);
    const key = `${accountId}:${gen}`;
    return runSingleFlight(
      this.inFlightAccountSyncs,
      key,
      async (sharedSignal) => {
        const account = this.accounts.getAccount(accountId);
        if (!account) throw new Error('This mailbox is not connected.');
        return this.noting(accountId, async () => {
          const mailbox = await this.mailboxOfAccount(account);
          return { provider: account.provider, ...(await this.syncMailbox(mailbox, limit, AbortSignal.any([this.disposeController.signal, sharedSignal]))) };
        }, sharedSignal);
      },
      signal,
    );
  }

  private async mailboxOfAccount(account: EmailAccountRecord): Promise<ConnectedMailbox> {
    const startGen = this.accounts.getAccountGeneration(account.id);
    const common = {
      accountId: account.id,
      key: account.id,
      address: account.emailAddress,
      nameOf: this.namesOfMails(account),
      isGone: (): boolean => {
        if (this.disposed || this.accounts.getAccountGeneration(account.id) !== startGen) return true;
        const current = this.accounts.getAccount(account.id);
        return !current
          || current.provider !== account.provider
          || current.emailAddress !== account.emailAddress
          || current.imapHost !== account.imapHost
          || current.imapPort !== account.imapPort
          || current.tokenEndpoint !== account.tokenEndpoint
          || current.tenantId !== account.tenantId
          || current.updatedAt !== account.updatedAt;
      },
    };
    if (account.provider !== 'imap-smtp') return { ...common, kind: account.provider === 'gmail-oauth' ? 'gmail' : 'outlook' };
    const source = await this.imapMailboxOf(account.id);
    if (!source) throw signInMissing(account);
    return { ...common, kind: 'imap', source };
  }

  /** The mailbox set up in the settings. */
  private async defaultMailbox(): Promise<ConnectedMailbox | undefined> {
    const common = (key: string): Pick<ConnectedMailbox, 'accountId' | 'key' | 'isGone'> => {
      this.settingsMailboxIs(key);
      return { accountId: 'default', key, isGone: () => this.disposed || this.settingsMailbox.isGone(key) };
    };
    const gmail = await this.configuredGmail();
    if (gmail) {
      const { address } = await readGmailProfile((url) => gmail(url, this.disposeController.signal));
      return { kind: 'gmail', ...common(nameOfGmail(address)), address, nameOf: (externalId) => externalId('default') };
    }
    const source = await this.imapMailboxOf('default');
    if (!source) return undefined;
    const [name, formerName] = namesInMails(source.mailbox);
    const nameOf: ConnectedMailbox['nameOf'] = (externalId, messageId) => {
      const former = externalId(formerName);
      const stored = this.db.query<{ messageId: string | null }, [string]>(
        "SELECT message_id AS messageId FROM mod_emails WHERE id = ? AND account_id = 'default'",
      ).get(externalMailId(former));
      return stored && !isOtherMail(stored.messageId, messageId) ? former : externalId(name);
    };
    return { kind: 'imap', ...common(nameOfImap(source.mailbox)), nameOf, source };
  }

  private settingsMailboxIs(name: string): void {
    const before = this.settingsMailbox.sharedName;
    if (this.settingsMailbox.isNow(name)) this.mailsChanged();
    if (this.settingsMailbox.sharedName !== before) this.onSettingsMailbox?.();
  }

  /**
   * Fetches what came in since the last time, up to `limit` mails. `goesOn` when there is more; the next call goes on
   * with it.
   */
  private async syncMailbox(mailbox: ConnectedMailbox, limit: number, signal: AbortSignal): Promise<{ readonly synced: number; readonly goesOn: boolean }> {
    try {
      const synced = mailbox.kind === 'imap' ? await this.syncImapMailbox(mailbox, limit, signal)
        : mailbox.kind === 'gmail' ? await this.syncGmailMailbox(mailbox, limit, signal)
          : await this.syncOutlookMailbox(mailbox, limit, signal);
      if (this.older.answersAgain(mailbox.key)) this.mailsChanged();
      return synced;
    } finally {
      this.tidyMailbox(mailbox);
    }
  }

  /**
   * After a sync, looks for mails of which it is not known whether they went out, and puts sent ones into their mailbox
   * that are missing there. That comes after the sync, and not with the sending, because some mail servers do it
   * themselves a little later. It also deletes copies of drafts that are left there from before. Nothing waits for it.
   */
  private tidyMailbox(mailbox: ConnectedMailbox): void {
    const { key, accountId } = mailbox;
    if (this.disposed || this.tidying.has(key)) return;
    const isDue = (id: string): boolean => this.sentMailPauses.isDue(id);
    const names = this.namesOf(accountId);
    const open = this.sentMails.openIn(names).filter(isDue);
    const missing = mailbox.kind === 'imap' ? this.sentMails.copiesMissingIn(accountId).filter(({ mailId }) => isDue(mailId)) : [];
    const drafts = mailbox.kind === 'imap' ? this.draftCopies.unsettledIn(names) : [];
    if (open.length === 0 && missing.length === 0 && drafts.length === 0) return;
    this.tidying.add(key);
    const { signal } = this.disposeController;
    void (async () => {
      // When the server does not answer, the others are for the next sync
      let isAnswering = true;
      for (const messageId of open) isAnswering &&= !mailbox.isGone() && await this.lookForSending(mailbox, messageId);
      for (const copy of missing) isAnswering &&= mailbox.kind === 'imap' && !mailbox.isGone() && await this.bringCopy(mailbox.source.mailbox, copy);
      for (const id of drafts) isAnswering &&= mailbox.kind === 'imap' && !mailbox.isGone() && await this.draftCopies.settleIn({ ...mailbox.source.mailbox, signal }, id, names);
    })().catch(() => { /* The next sync tries it again */ }).finally(() => this.tidying.delete(key));
  }

  /**
   * Looks whether a mail is among the sent ones of its account that may have gone out. When it is, it counts as sent.
   * When it isn't, that says nothing: not every mail server keeps what it sends. False when there was no answer.
   */
  private async lookForSending(mailbox: ConnectedMailbox, messageId: string): Promise<boolean> {
    const sending = this.sentMails.openSending(messageId);
    if (!sending || this.draftsOnTheWay.has(sending.draft.id)) return true;
    const { draft } = sending;
    if (!this.draftOf(draft.id)) {
      this.addedFiles.drop(this.sentMails.end(messageId));
      return true;
    }
    const { signal } = this.disposeController;
    let wentOut: boolean;
    try {
      wentOut = await this.isAmongSent(mailbox, sending, signal);
    } catch {
      if (!this.disposed) this.sentMailPauses.failed(messageId);
      return false;
    }
    if (!wentOut) this.sentMailPauses.failed(messageId);
    if (!wentOut || this.disposed || this.draftsOnTheWay.has(draft.id) || !this.sentMails.openSending(messageId)) return true;
    this.sentMailPauses.done(messageId);
    this.draftsOnTheWay.add(draft.id);
    try {
      if (mailbox.kind === 'gmail') {
        // Its own copy is here already
        this.addedFiles.drop(this.sentMails.end(messageId));
        await this.withDraftNow(draft, (now, stays) => {
          if (now && !stays) this.letGoOfDraft(draft.id, this.takeDraftOut(now));
        });
      } else {
        const here = sending.files.filter(({ id }) => this.findAttachment(id) !== null);
        const { files, written, letGo } = await this.takeFiles(here, { draftId: draft.id, signal });
        try {
          await written;
          await this.keepSent({ ...sending, accountId: mailbox.accountId }, files);
        } finally {
          letGo();
        }
      }
    } finally {
      this.draftsOnTheWay.delete(draft.id);
      this.mailsChanged();
    }
    return true;
  }

  private async isAmongSent(mailbox: ConnectedMailbox, mail: HandedOver, signal: AbortSignal): Promise<boolean> {
    const { messageId, toAddr, subject, writtenAt } = mail;
    if (mailbox.kind === 'imap') return withSentFolder({ ...mailbox.source.mailbox, signal }, (folder) => folder.has(messageId));
    if (mailbox.kind === 'gmail') {
      // Gmail gives it another Message-ID, and what it sent comes here with the sync.
      const sent = this.db.query<StoredText & { readonly to: string }, [string, number, string]>(
        `SELECT to_addr AS "to", body, text_rest FROM mod_emails
         WHERE account_id = ? AND received_at >= ? AND subject = ? AND folder = 'sent' AND id LIKE 'ext\\_%' ESCAPE '\\'`,
      ).all(mailbox.accountId, writtenAt - CLOCKS_APART_MS, subject);
      const says = async (to: string, text: StoredText): Promise<string> => doInSteps(mailSaysInSteps(to, await this.longTexts.read(text)));
      const itSays = sent.length > 0 ? await says(toAddr, mail) : '';
      for (const { to, ...text } of sent) if (await says(to, text) === itSays) return true;
      return false;
    }
    const body = await this.longTexts.read(mail);
    const api = mailApi('Outlook', await this.askerOf(mailbox, signal), signal);
    const to = parseRecipients(toAddr).mailboxes[0]!.address;
    return await askOutlookForSentId(api, { sentAt: writtenAt, to, subject, body }) !== undefined;
  }

  /** Puts a sent mail into its mailbox unless it is there. False when that failed. */
  private async bringCopy(mailbox: ImapMailbox, { mailId, writtenAt }: MissingCopy): Promise<boolean> {
    const { signal } = this.disposeController;
    try {
      const mail = await this.wholeMail(mailId);
      if (mail?.messageId) {
        const { messageId } = mail;
        const date = new Date(writtenAt);
        await withSentFolder({ ...mailbox, signal }, async (folder) => {
          if (await folder.has(messageId)) return;
          const { files, letGo } = await this.takeFiles(this.filesOf(mailId), { draftId: mailId, signal });
          try {
            await folder.put(await composedOf(mail, files, signal, { messageId, date }), date);
          } finally {
            letGo();
          }
        });
      }
    } catch (err) {
      if (this.disposed) return false;
      this.sentMails.copyFailed(mailId, err instanceof Error ? err.message : String(err));
      this.sentMailPauses.failed(mailId);
      this.mailsChanged();
      return false;
    }
    if (this.disposed) return false;
    this.sentMailPauses.done(mailId);
    if (this.sentMails.copyIsThere(mailId)) this.mailsChanged();
    return true;
  }

  /** Asks Gmail or Outlook for a mailbox. */
  private async askerOf(mailbox: ConnectedMailbox, signal: AbortSignal): Promise<AccountRequest> {
    const request = await this.apiRequestOf(mailbox.accountId, mailbox.kind === 'gmail' ? 'gmail-oauth' : 'msgraph-oauth', signal);
    if (!request) throw new Error('This mailbox is not connected any more');
    return request;
  }

  private async syncGmailMailbox(mailbox: ConnectedMailbox, limit: number, signal: AbortSignal): Promise<{ readonly synced: number; readonly goesOn: boolean }> {
    const { accountId, key } = mailbox;
    const isStale = (): boolean => signal.aborted || mailbox.isGone();
    const externalId = (gmailId: string): string => mailbox.nameOf((name) => gmailExternalId(name, gmailId));
    const cursor = this.supervisor.getCursor(key, 'INBOX');
    const ask = await this.askerOf(mailbox, signal);
    const request: GmailRequest = (url) => ask(url, signal);
    const delta = await syncGmail(request, cursor?.historyId, limit, { isStored: this.isKnownIn(mailbox), signal });
    if (isStale()) return { synced: 0, goesOn: false };
    this.goneDrafts.deleteThem();
    const isFollowed = cursor?.historyId !== undefined && !delta.historyReset;
    const isNews = this.newsOfSync(mailbox);
    if (this.noteGap(mailbox, isFollowed, delta.messages) && !isFollowed) this.gmailChangesMissed.add(key);
    const synced = await this.keepFetched(mailbox, delta.messages, isNews);
    if (isStale()) return { synced, goesOn: false };
    this.applyGmailChanges(delta.changes, externalId);
    if (delta.nextHistoryId) {
      this.supervisor.saveCursor({ accountId: key, mailbox: 'INBOX', historyId: delta.nextHistoryId, resetHistoryId: delta.historyReset });
    } else if (delta.historyReset) {
      this.supervisor.saveCursor({ accountId: key, mailbox: 'INBOX', historyId: null });
    }
    this.catchUp(mailbox);
    if (this.gmailChangesMissed.has(key) || !this.gmailFoldersChecked.has(key)) {
      try {
        const input = { accountId, externalId, request, ownAddress: mailbox.address, isStale };
        // Mails of the mailbox in the settings that 4.3.0 and before stored carry the time they were fetched as their date.
        await this.alignGmailFolders({ ...input, mails: 'without labels', ignoreDates: accountId === 'default' });
        if (this.gmailChangesMissed.has(key)) await this.alignGmailFolders({ ...input, mails: 'with labels' });
        if (isStale()) return { synced, goesOn: false };
        this.gmailFoldersChecked.add(key);
        this.gmailChangesMissed.delete(key);
      } catch { /* the mails are here; their folders are looked at again with the next sync */ }
    }
    return { synced, goesOn: delta.goesOn };
  }

  private async syncOutlookMailbox(mailbox: ConnectedMailbox, limit: number, signal: AbortSignal): Promise<{ readonly synced: number; readonly goesOn: boolean }> {
    const { accountId, key } = mailbox;
    const isStale = (): boolean => signal.aborted || mailbox.isGone();
    // Up to where it was fetched before it was connected again. An account synced by 4.3.0 or before has mails but no
    // mark; the oldest of them is where to go on from, which also brings in what was skipped then.
    const before = readWalk(this.db, key, GAP)?.until;
    const syncedUntil = this.supervisor.getCursor(key, 'INBOX')?.historyId
      ?? (before !== undefined ? new Date(before).toISOString() : this.oldestFetchedAt(accountId));
    const inbox = await syncOutlook(await this.askerOf(mailbox, signal), {
      limit, syncedUntil, isStored: this.isKnownIn(mailbox), signal,
    });
    if (isStale()) return { synced: 0, goesOn: false };
    const isNews = this.newsOfSync(mailbox);
    if (syncedUntil === undefined) this.noteFirstMails(key, inbox.messages);
    const synced = await this.keepFetched(mailbox, inbox.messages, isNews);
    if (isStale()) return { synced, goesOn: false };
    if (inbox.syncedUntil !== undefined) {
      this.supervisor.saveCursor({ accountId: key, mailbox: 'INBOX', historyId: inbox.syncedUntil });
      if (before !== undefined) dropWalks(this.db, key, GAP);
    }
    this.catchUp(mailbox);
    return { synced, goesOn: inbox.goesOn };
  }

  private async syncImapMailbox(
    mailbox: Extract<ConnectedMailbox, { kind: 'imap' }>, limit: number, signal: AbortSignal,
  ): Promise<{ readonly synced: number; readonly goesOn: boolean }> {
    const { key, source } = mailbox;
    const isStale = (): boolean => signal.aborted || mailbox.isGone();
    if (isStale()) return { synced: 0, goesOn: false };
    const cursor = this.supervisor.getCursor(key, 'INBOX');
    const { messages, goesOn } = await fetchNewViaImap({
      ...source.mailbox, limit, sinceUid: cursor?.lastUid, expectedUidValidity: cursor?.uidValidity, signal,
    });
    if (isStale()) return { synced: 0, goesOn: false };
    const numbering = messages.findLast((m) => m.uidValidity !== undefined)?.uidValidity ?? cursor?.uidValidity;
    const isRenumbered = cursor?.uidValidity !== undefined && numbering !== cursor.uidValidity;
    const isNews = this.newsOfSync(mailbox);
    this.noteGap(mailbox, cursor?.lastUid !== undefined && !isRenumbered, messages);
    const synced = await this.keepFetchedViaImap(mailbox, messages, numbering ?? 0, isNews);
    if (isStale()) return { synced, goesOn: false };
    const lastUid = Math.max(isRenumbered ? 0 : cursor?.lastUid ?? 0, ...messages.map(({ uid }) => uid ?? 0));
    if (lastUid > 0 || numbering !== undefined) {
      this.supervisor.saveCursor({
        accountId: key,
        mailbox: 'INBOX',
        ...(numbering !== undefined ? { uidValidity: numbering } : {}),
        ...(lastUid > 0 || isRenumbered ? { lastUid } : {}),
      });
    }
    this.catchUp(mailbox);
    return { synced, goesOn };
  }

  /** Whether a mail in Gmail or Outlook is stored here, also as one that was sent from here, or is a draft that is gone here. */
  private isKnownIn(mailbox: ConnectedMailbox): (remoteId: string) => boolean {
    const names = mailbox.kind === 'gmail' ? this.namesOf(mailbox.accountId) : [];
    return (remoteId) => {
      const externalId = this.remoteName(mailbox, remoteId);
      return this.isStored(externalMailId(externalId)) || this.isStored(sentMailId(externalId))
        || names.some((name) => this.goneDrafts.has(externalMailId(gmailExternalId(name, remoteId))));
    };
  }

  private remoteName({ kind, nameOf }: ConnectedMailbox, remoteId: string): string {
    return nameOf((name) => (kind === 'gmail' ? gmailExternalId(name, remoteId) : `msgraph:${name}:${remoteId}`));
  }

  /** Which mails of a sync have come in since the mailbox was connected. Asked before its first mails are noted. */
  private newsOfSync(mailbox: ConnectedMailbox): (mail: NewMail) => boolean {
    const { accountId, key, kind } = mailbox;
    if (readWalk(this.db, key, GAP) !== undefined || this.supervisor.getCursor(key, 'INBOX') !== null) return this.newsOf(mailbox, true);
    const newest = this.newestFetched(accountId, kind === 'imap', 'received_at DESC LIMIT 1');
    if (newest === undefined) return () => false;
    // The server in the settings has another name now. Nobody knows whether that is another mailbox.
    return accountId === 'default' ? ({ arrivedAt, receivedAt }) => (arrivedAt ?? receivedAt ?? 0) > newest : this.newsOf(mailbox, true);
  }

  /** The same for other mails. `otherwise` is said of a mailbox of which nobody knows when it was connected. */
  private newsOf({ accountId }: ConnectedMailbox, otherwise: boolean): (mail: NewMail) => boolean {
    const connectedAt = this.accounts.getAccount(accountId)?.createdAt;
    // Without a time it is one that has only just come in, and that its server did not send
    return ({ arrivedAt, receivedAt }) => (connectedAt === undefined ? otherwise : (arrivedAt ?? receivedAt ?? Date.now()) > connectedAt - CLOCKS_APART_MS);
  }

  /** Stores mails from Gmail or Outlook; returns how many were not here yet. The lists hear of them unless `isQuiet`. */
  private async keepFetched(
    mailbox: ConnectedMailbox, mails: readonly FetchedMail[], isNews: (mail: NewMail) => boolean, isQuiet = false,
  ): Promise<number> {
    const isKnown = this.isKnownIn(mailbox);
    const pace = new Pace();
    let kept = 0;
    for (const mail of mails) {
      if (mailbox.isGone()) break;
      if (isKnown(mail.remoteId)) continue;
      const before = mailbox.kind === 'outlook' ? await this.wasAwayInOutlook(mailbox, mail) : undefined;
      if (before !== undefined) {
        this.returnedMails.cameBack(before, externalMailId(this.remoteName(mailbox, mail.remoteId)), undefined);
        continue;
      }
      await this.storeInbound({
        ...mail, externalId: this.remoteName(mailbox, mail.remoteId), accountId: mailbox.accountId, isNews: isNews(mail),
      }, mailbox.isGone);
      kept += 1;
      if (pace.isDue()) await pace.rest();
    }
    if (kept > 0 && !isQuiet) this.mailsChanged();
    return kept;
  }

  /** The same for mails from an IMAP server. */
  private async keepFetchedViaImap(
    mailbox: Extract<ConnectedMailbox, { kind: 'imap' }>, mails: readonly ImapFetchedMessage[], numbering: number,
    isNews: (mail: NewMail) => boolean, isQuiet = false,
  ): Promise<number> {
    const nameOf = (mail: ImapFetchedMessage): string => mailbox.nameOf(
      (name) => (mail.uid !== undefined ? `imap:${name}:${numbering}:${mail.uid}` : `imap:${name}:${mail.fromAddr}|${mail.subject}|${mail.body.slice(0, 256)}`),
      mail.messageId ?? '',
    );
    const isKnown = (mail: ImapFetchedMessage): boolean => this.isStored(externalMailId(nameOf(mail))) || this.hadOtherNumber(mailbox, numbering, mail);
    const wereAway = await this.wereAwayFromInbox(mailbox, mails.filter((mail) => mail.uid !== undefined && !isKnown(mail)), numbering);
    const pace = new Pace();
    let kept = 0;
    for (const mail of mails) {
      if (mailbox.isGone()) break;
      if (isKnown(mail)) continue;
      const { uidValidity: _, attachments, ...rest } = mail;
      const externalId = nameOf(mail);
      const before = wereAway.get(mail);
      if (before !== undefined) {
        this.returnedMails.cameBack(before, externalMailId(externalId), mail.uid);
        continue;
      }
      await this.storeInbound({
        ...rest, received: attachments, externalId, accountId: mailbox.accountId, alreadyDecodedRfc2047: true, isNews: isNews(mail),
      }, mailbox.isGone);
      kept += 1;
      if (pace.isDue()) await pace.rest();
    }
    if (kept > 0 && !isQuiet) this.mailsChanged();
    return kept;
  }

  /** Whether a mail was stored before its server numbered the mailbox anew. */
  private hadOtherNumber(mailbox: Extract<ConnectedMailbox, { kind: 'imap' }>, numbering: number, mail: MailOnImap): boolean {
    return this.alikeViaImap(mailbox, mail).some(({ id, uid }) => !mailbox.source.hadNumber(id, numbering, uid));
  }

  /**
   * Mails that are stored already, each with the id it has here: they left the inbox elsewhere and came back, and got
   * another number with that. Of two that are in the inbox at once, both are kept.
   */
  private async wereAwayFromInbox(
    mailbox: Extract<ConnectedMailbox, { kind: 'imap' }>, mails: readonly ImapFetchedMessage[], numbering: number,
  ): Promise<ReadonlyMap<ImapFetchedMessage, string>> {
    const stored = mails.flatMap((mail) => {
      const alike = this.alikeViaImap(mailbox, mail);
      return alike.length > 0 ? [{ mail, alike }] : [];
    });
    const wereAway = new Map<ImapFetchedMessage, string>();
    if (stored.length === 0) return wereAway;
    const uids = new Set(stored.flatMap(({ alike }) => alike.map(({ uid }) => uid)));
    const there = await numbersInInbox({ ...mailbox.source.mailbox, signal: this.disposeController.signal }, [...uids], numbering);
    const isTaken = new Set<string>();
    for (const { mail, alike } of stored) {
      const before = alike.find(({ id, uid }) => !there.has(uid) && !isTaken.has(id));
      if (!before) continue;
      wereAway.set(mail, before.id);
      isTaken.add(before.id);
    }
    return wereAway;
  }

  /** The same for a mail in Outlook, which gives a mail another id whenever it is moved. */
  private async wasAwayInOutlook(mailbox: ConnectedMailbox, { messageId }: FetchedMail): Promise<string | undefined> {
    const alike = messageId
      ? this.db.query<{ id: string }, [string, string]>("SELECT id FROM mod_emails WHERE message_id = ? AND account_id = ? AND id LIKE 'ext\\_%' ESCAPE '\\'")
        .all(sanitizeInboundHeader(messageId), mailbox.accountId)
      : [];
    if (!messageId || alike.length === 0) return undefined;
    const there = await this.mailsInOutlook(mailbox, messageId);
    return there && alike.find(({ id }) => !there.has(id))?.id;
  }

  /** The ids here of the mails with this Message-ID that are in the inbox of Outlook; undefined when it does not look for such a one. */
  private async mailsInOutlook(mailbox: ConnectedMailbox, messageId: string): Promise<ReadonlySet<string> | undefined> {
    const { signal } = this.disposeController;
    const inInbox = await outlookIdsInInbox(await this.askerOf(mailbox, signal), messageId, signal);
    return inInbox && new Set(inInbox.map((remoteId) => {
      const id = externalMailId(this.remoteName(mailbox, remoteId));
      return this.returnedMails.mailOf(id) ?? id;
    }));
  }

  /**
   * 4.7.1 and before stored a mail once more each time it came back into the inbox. Of those that say the same, only as many
   * stay as are in the inbox now. Runs beside the syncs until the mail server has answered once.
   */
  private async joinStoredTwice(mailbox: ConnectedMailbox): Promise<void> {
    const messageIds = this.returnedMails.storedTwice(mailbox.accountId);
    if (messageIds.length === 0 || mailbox.kind === 'gmail') return;
    const there = new Set<string>();
    if (mailbox.kind === 'imap') {
      const mails = messageIds.flatMap((messageId) => this.alikeViaImap(mailbox, { messageId }));
      const numbering = this.supervisor.getCursor(mailbox.key, 'INBOX')?.uidValidity ?? 0;
      const numbers = await numbersInInbox({ ...mailbox.source.mailbox, signal: this.disposeController.signal }, mails.map(({ uid }) => uid), numbering);
      for (const { id, uid } of mails) if (numbers.has(uid) && mailbox.source.hadNumber(id, numbering, uid)) there.add(id);
    } else {
      for (const messageId of messageIds) for (const id of await this.mailsInOutlook(mailbox, messageId) ?? []) there.add(id);
    }
    if (mailbox.isGone()) return;
    for (const messageId of messageIds) this.joinAlike(mailbox.accountId, messageId, there);
  }

  /** Keeps the first one of the stored mails that say the same, and more only when more of them are `there`, in the inbox. */
  private joinAlike(accountId: string, messageId: string, there: ReadonlySet<string>): void {
    const left = this.db.transaction(() => {
      const mails = this.db.query<{ id: string; uid: number | null; triage: string | null; says: string }, [string, string]>(
        `SELECT id, uid, triage_status AS triage, json_array(from_addr, subject, ${WHOLE_TEXT}) AS says FROM mod_emails
         WHERE message_id = ? AND account_id = ? AND id LIKE 'ext\\_%' ESCAPE '\\' ORDER BY rowid`,
      ).all(messageId, accountId);
      this.returnedMails.isSettled(mails.map(({ id }) => id));
      return [...new Set(mails.map(({ says }) => says))].flatMap((says) => {
        const alike = mails.filter((mail) => mail.says === says);
        const staying = alike.slice(0, Math.max(1, alike.filter(({ id }) => there.has(id)).length));
        const away = staying.filter(({ id }) => !there.has(id));
        return alike.slice(staying.length).flatMap(({ id, uid, triage }) => {
          const now = (there.has(id) ? away.shift() : undefined) ?? staying[0]!;
          this.returnedMails.cameBack(now.id, id, there.has(id) && uid !== null ? uid : undefined);
          if (triage === 'matched') this.db.query("UPDATE mod_emails SET triage_status = 'matched' WHERE id = ?").run(now.id);
          this.db.query('UPDATE mod_email_expectations SET matched_email_id = ? WHERE matched_email_id = ?').run(now.id, id);
          return this.takeOut(id, 'inbox') ?? [];
        });
      });
    })();
    for (const mail of left) this.letGoOf(mail);
  }

  /** The stored mails of an account that say the same as one on its IMAP server. */
  private alikeViaImap({ accountId }: ConnectedMailbox, mail: MailOnImap): ReadonlyArray<{ readonly id: string; readonly uid: number }> {
    return mail.messageId
      ? this.db.query<{ id: string; uid: number }, [string, string]>(
        'SELECT id, uid FROM mod_emails WHERE message_id = ? AND account_id = ? AND uid IS NOT NULL',
      ).all(mail.messageId, accountId)
      : this.db.query<{ id: string; uid: number }, [string, number, string, string]>(
        `SELECT id, uid FROM mod_emails
         WHERE account_id = ? AND received_at = ? AND from_addr = ? AND subject = ? AND message_id IS NULL AND uid IS NOT NULL`,
      ).all(accountId, mail.receivedAt ?? 0, mail.fromAddr ?? '', mail.subject ?? '');
  }

  /**
   * Called before the mails of a sync are stored. When it could not go on from where the last one ended (`isFollowed`),
   * mails between the two can be missing. In 4.4.0 and before that went unnoticed, so a mailbox from then is looked
   * through once, back to when it was connected. Returns whether mails were here before.
   */
  private noteGap({ accountId, key, kind }: ConnectedMailbox, isFollowed: boolean, mails: readonly NewMail[]): boolean {
    const gap = readWalk(this.db, key, GAP);
    const isLookedThrough = gap !== undefined;
    if (isFollowed && isLookedThrough) return true;
    const last = this.newestFetched(accountId, kind === 'imap', 'received_at DESC LIMIT 1');
    if (last === undefined) {
      if (!isLookedThrough) this.noteFirstMails(key, mails);
      // An IMAP server names no place to go on from in an empty inbox. All that is there now came in since.
      else if (kind === 'imap' && !gap.place && mails.length > 0) openGap(this.db, key, 0);
      return false;
    }
    const connectedAt = isLookedThrough ? last : this.firstFetched(accountId, kind === 'imap') ?? last;
    openGap(this.db, key, (isFollowed ? connectedAt : Math.min(last, connectedAt)) - GAP_MARGIN_MS);
    return true;
  }

  /** The first sync of a mailbox brought its newest mails, so nothing is missing above the lowest of them. */
  private noteFirstMails(key: string, mails: readonly NewMail[]): void {
    const times = mails.flatMap((mail) => mail.arrivedAt ?? mail.receivedAt ?? []);
    saveWalk(this.db, key, GAP, { ...(times.length > 0 ? { place: { at: Math.min(...times) } } : {}), isDone: true });
  }

  private newestFetched(accountId: string, isImap: boolean, some: string): number | undefined {
    return this.db.query<{ at: number | null }, [string]>(
      `SELECT MAX(at) AS at FROM (
         SELECT received_at AS at FROM mod_emails
         WHERE account_id = ? AND id LIKE 'ext\\_%' ESCAPE '\\' AND uid IS ${isImap ? 'NOT NULL' : 'NULL'} ORDER BY ${some})`,
    ).get(accountId)?.at ?? undefined;
  }

  /** When the newest mail came in of the first ones that were stored for an account; those were its newest then. */
  private firstFetched(accountId: string, isImap: boolean): number | undefined {
    return this.newestFetched(accountId, isImap, 'rowid LIMIT 10');
  }

  /** The next step of a list or a search through the older mails; see `OlderMails`. */
  private async stepToOlder(key: string, wish: WalkWish, signal: AbortSignal): Promise<(Reached & { readonly kept: number }) | undefined> {
    const account = this.accounts.getAccount(key);
    // The older mails of the other mailboxes don't wait until another password manager has given a key. This one goes on when it has.
    const awaited = this.heldKeysToRead.awaited(account?.id ?? 'default');
    if (awaited !== undefined) throw new Error(awaited);
    const mailbox = account ? await this.mailboxOfAccount(account) : await this.defaultMailbox();
    if (mailbox?.key !== key) {
      // The settings name another mailbox now.
      dropWalks(this.db, key);
      return undefined;
    }
    // Who asked for them reads its list again; the others get them when they come to them.
    const reached = await this.stepDown(mailbox, wish, AbortSignal.any([this.disposeController.signal, signal]), true);
    return mailbox.isGone() ? undefined : reached;
  }

  /** The mailboxes that older mails can come from. */
  private readonly mailboxesOnServer = (): readonly MailboxOnServer[] => [
    ...this.db.query<{ key: string }, []>("SELECT DISTINCT mailbox AS key FROM mod_email_walks WHERE mailbox >= 'default-' AND mailbox < 'default.'")
      .all().map(({ key }) => ({ key, name: SETTINGS_MAILBOX, isInboxOnly: !key.startsWith('default-gmail') })),
    ...this.accounts.listAccounts().map((account) => ({ key: account.id, name: describeAccount(account), isInboxOnly: account.provider !== 'gmail-oauth' })),
  ];

  /** Fetches the next mails further down a mailbox that are not here yet, and stores them. */
  private async stepDown(
    mailbox: ConnectedMailbox, wish: WalkWish, signal: AbortSignal, isQuiet = false,
  ): Promise<Reached & { readonly kept: number }> {
    const isNews = this.newsOf(mailbox, false);
    if (mailbox.kind === 'imap') {
      const { mails, place, isDone } = await walkInbox({ ...mailbox.source.mailbox, signal }, wish, (uid, numbering, messageId) => (
        this.isStored(externalMailId(mailbox.nameOf((name) => `imap:${name}:${numbering}:${uid}`, messageId)))
        || (messageId !== '' && this.hadOtherNumber(mailbox, numbering, { messageId }))
      ));
      return { place, isDone, kept: await this.keepFetchedViaImap(mailbox, mails, place.numbering ?? 0, isNews, isQuiet) };
    }
    const ask = await this.askerOf(mailbox, signal);
    const isKnown = this.isKnownIn(mailbox);
    const { mails, place, isDone } = mailbox.kind === 'gmail'
      ? await walkGmail((url) => ask(url, signal), wish, isKnown, signal)
      : await walkOutlook(ask, wish, isKnown, signal);
    return { place, isDone, kept: await this.keepFetched(mailbox, mails, isNews, isQuiet) };
  }

  /** Fetches the mails that came in while a mailbox was not followed. */
  private async closeGap(mailbox: ConnectedMailbox): Promise<void> {
    let walk = readWalk(this.db, mailbox.key, GAP);
    while (walk && !walk.isDone && !mailbox.isGone()) {
      const { place, isDone, kept } = await this.stepDown(mailbox, { ...walk, words: [] }, this.disposeController.signal);
      if (mailbox.isGone()) return;
      const now = readWalk(this.db, mailbox.key, GAP);
      if (Bun.deepEquals(now, walk)) {
        const isStuck = !isDone && kept === 0 && Bun.deepEquals(place, walk.place);
        // Everything is here now down to where it began.
        walk = { ...walk, place: isDone ? { at: Math.min(place.at, walk.until ?? place.at) } : place, isDone };
        saveWalk(this.db, mailbox.key, GAP, walk);
        if (isStuck) return;
      } else {
        // The mailbox was lost sight of once more meanwhile, so it is walked down again from the top.
        walk = now;
      }
    }
  }

  /** What is still missing of a mailbox comes beside its syncs. */
  private catchUp(mailbox: ConnectedMailbox): void {
    this.catchUpOldMails(mailbox.accountId, mailbox.kind === 'imap', mailbox.isGone);
    void this.joinStoredTwice(mailbox).catch(() => { /* the next sync goes on with it */ });
    if (mailbox.kind === 'outlook' || this.closingGaps.has(mailbox.key)) return;
    this.closingGaps.add(mailbox.key);
    void this.closeGap(mailbox)
      .catch(() => { /* the next sync goes on with it */ })
      .finally(() => this.closingGaps.delete(mailbox.key));
  }

  /** How the stored mails of an account are looked up in it: those that came from an IMAP server, or the others. */
  private oldMailLookUp(accountId: string, isImap: boolean): OldMailLookUp {
    const notConnected = (): Error => new Error(`The email account "${accountId}" is not connected any more`);
    if (isImap) {
      return {
        isImap,
        // Every look logs in anew
        atOnce: 25,
        pauseMs: 5_000,
        lookUp: async (mails, signal) => {
          const source = await this.imapMailboxOf(accountId);
          if (!source) throw notConnected();
          const answers = await readStoredImapMails({ ...source.mailbox, signal }, mails.map((mail) => ({
            mail, uid: mail.uid ?? 0, messageId: mail.messageId, isTextBroken: mail.isTextBroken,
            isNumberedBy: (numbering: number) => source.hadNumber(mail.id, numbering, mail.uid ?? 0),
          })));
          return new Map([...answers].map(([{ mail }, answer]) => [mail, answer]));
        },
      };
    }
    return {
      isImap,
      atOnce: 1,
      pauseMs: 0,
      lookUp: async (mails, signal) => {
        const isGmail = accountId === 'default' || this.accounts.getAccount(accountId)?.provider === 'gmail-oauth';
        const request = await this.apiRequestOf(accountId, isGmail ? 'gmail-oauth' : 'msgraph-oauth', signal);
        if (!request) throw notConnected();
        const api = mailApi(isGmail ? 'Gmail' : 'Outlook', request, signal);
        const answers = new Map<OldMail, MailAnswer>();
        for (const mail of mails) {
          try {
            const found = isGmail ? await this.findInGmail(accountId, mail, api, request, signal) : await this.findInOutlook(mail, api, request, signal);
            answers.set(mail, found ?? 'gone');
          } catch (err) {
            // It is the mail only when the service answers at all.
            await api.json(isGmail ? GMAIL_PROFILE : `${OUTLOOK_MAILBOX}/messages?$top=1&$select=id`).catch(() => { throw err; });
            answers.set(mail, 'refused');
          }
        }
        return answers;
      },
    };
  }

  private async findInGmail(
    accountId: string, mail: OldMail, api: MailApi, request: AccountRequest, signal: AbortSignal,
  ): Promise<FoundMail | undefined> {
    const names = this.namesOf(accountId);
    const id = await findGmailMail(api, {
      until: mail.receivedAt,
      isIt: (gmailId) => names.some((name) => externalMailId(gmailExternalId(name, gmailId)) === mail.id),
    });
    if (id === undefined) return undefined;
    const now = await fetchGmailMail((url) => request(url, signal), id, { mayWait: true });
    if (now === 'gone') return undefined;
    if (now === 'failed') throw new Error('Gmail did not send the mail');
    const address = (name: string): string => formatDecodedAddressHeader(now.header(name) ?? '');
    return {
      ...(now.isTextRead ? { text: now.text } : {}),
      isIncomplete: now.isIncomplete,
      attachments: now.attachments ?? [],
      from: address('from'),
      to: address('to'),
      replyTo: replyAddresses(now.header('reply-to'), now.header('from') ?? ''),
      subject: sanitizeInboundHeader(decodeRfc2047(now.header('subject') ?? '')),
    };
  }

  private async findInOutlook(mail: OldMail, api: MailApi, request: AccountRequest, signal: AbortSignal): Promise<FoundMail | undefined> {
    const id = mail.messageId ? await findOutlookMail(api, mail.messageId) : undefined;
    return id === undefined ? undefined : readOutlookMail(request, id, signal);
  }

  /** Ask an account for what its stored mails miss. Runs beside its syncs, once at a time. */
  private catchUpOldMails(accountId: string, isImap: boolean, isStopped: () => boolean): void {
    if (this.catchingUp.has(accountId)) return;
    this.catchingUp.add(accountId);
    void lookAtOldMails({
      ...this.oldMailLookUp(accountId, isImap),
      db: this.db, texts: this.longTexts, accountId, signal: this.disposeController.signal, isStopped, onChanged: this.mailsChanged, onCome: this.hasComeLater,
    })
      .catch(() => { /* the next sync goes on with it */ })
      .finally(() => this.catchingUp.delete(accountId));
  }

  /** Ask the mail server at once for what a stored mail misses, as somebody wants to read it now. `isNeeded`: also when nobody knows yet whether it misses something. */
  async completeMail(id: string, signal?: AbortSignal, isNeeded = false): Promise<void> {
    const waiting = waitingMail(this.db, id);
    if (!waiting || !(waiting.isKnown || isNeeded)) return;
    const { mail, accountId } = waiting;
    await runSingleFlight(this.completingMails, id, async (shared) => {
      const within = AbortSignal.any([this.disposeController.signal, shared]);
      const answers = await this.oldMailLookUp(accountId, mail.uid !== null).lookUp([mail], within)
        .catch(() => new Map<OldMail, MailAnswer>()); // It stays as it is, and says what is missing.
      if (!this.disposed && await keepAnswers({ db: this.db, texts: this.longTexts, onCome: this.hasComeLater }, answers, 'opened')) this.mailsChanged();
    }, signal);
  }

  /** Classify the owner's preferred reply register from recent sent emails using `emailStyleProfileBattery`. */
  async classifyStyleProfile(sampleLimit = 5): Promise<{
    readonly register: 'concise_casual' | 'warm_professional' | 'formal_executive';
    readonly evaluatedBy: 'system-one' | 'heuristic';
    readonly sampleCount: number;
  }> {
    const { messages: sent } = await this.page({ folder: 'sent', limit: Math.max(1, Math.min(20, sampleLimit)), previewChars: 4_000 });
    const samples = firstChars(sent.map((m) => m.body).join('\n—\n'), 4_000);
    const port = this.transport?.judgmentPort?.();
    if (port && samples.trim() && !this.disposed) {
      try {
        const run = await withCallLimit(port, CALL_LIMIT_MS, this.disposeController.signal, (signal) => (
          emailStyleProfileBattery.run(port, { samples }, { site: 'mod-email.style-profile', signal })
        ));
        if (run.readings.register.outcome === 'act') {
          return {
            register: run.readings.register.choice,
            evaluatedBy: 'system-one',
            sampleCount: sent.length,
          };
        }
      } catch { /* fall through to heuristic */ }
    }
    const lower = samples.toLowerCase();
    const register = /\b(dear|sincerely|regards|correspondence|respectfully)\b/.test(lower)
      ? 'formal_executive'
      : samples.length > 0 && samples.length / Math.max(1, sent.length) < 80
        ? 'concise_casual'
        : 'warm_professional';
    return { register, evaluatedBy: 'heuristic', sampleCount: sent.length };
  }

  async diagnoseImapRefusal(responseLine: string): Promise<{ readonly cause: string; readonly evaluatedBy: 'deterministic' | 'system-one' }> {
    const lower = responseLine.toLowerCase();
    if (/application-specific password|app password/.test(lower)) return { cause: 'app_password_required', evaluatedBy: 'deterministic' };
    if (/xoauth2|invalid credentials.*oauth|token expired/.test(lower)) return { cause: 'oauth_expired', evaluatedBy: 'deterministic' };
    if (/too many|simultaneous connections|throttl|rate limit|unavailable/.test(lower)) return { cause: 'rate_limited', evaluatedBy: 'deterministic' };
    if (/nonexistent|mailbox.*not found|trycreate/.test(lower)) return { cause: 'mailbox_missing', evaluatedBy: 'deterministic' };
    const port = this.transport?.judgmentPort?.();
    if (port && !this.disposed) {
      try {
        const run = await withCallLimit(port, CALL_LIMIT_MS, this.disposeController.signal, (signal) => (
          imapRefusalReadingBattery.run(port, { response: firstChars(responseLine, 1000) }, { site: 'mod-email.imap-refusal', signal })
        ));
        if (run.readings.cause.outcome === 'act') {
          return { cause: run.readings.cause.choice, evaluatedBy: 'system-one' };
        }
      } catch { /* fall through cleanly to deterministic unknown */ }
    }
    return { cause: 'unknown', evaluatedBy: 'deterministic' };
  }

  /**
   * Fetch new mail for every connected account and for the mailbox set up in the settings, if there is one.
   * One that fails does not keep the others from being fetched; it fails as a whole only when nothing could be.
   */
  async syncAll(limit = 10, signal?: AbortSignal): Promise<{
    readonly synced: number;
    readonly provider: string;
    /** How many mailboxes there are. */
    readonly mailboxes: number;
    readonly failed: ReadonlyArray<{ readonly mailbox: string; readonly error: string }>;
    /** Whether more mails came in than these; they are being fetched. */
    readonly goesOn: boolean;
  }> {
    type Synced = Awaited<ReturnType<EmailService['syncInbound'] | EmailService['syncAccount']>>;
    const jobs: ReadonlyArray<{ readonly id: string; readonly mailbox: string; readonly run: () => Promise<Synced> }> = [
      { id: 'default', mailbox: SETTINGS_MAILBOX, run: () => this.syncInbound(limit, signal) },
      ...this.accounts.listAccounts().map((a) => ({ id: a.id, mailbox: describeAccount(a), run: () => this.syncAccount(a.id, limit, signal) })),
    ];
    const results = await Promise.allSettled(jobs.map((job) => job.run()));
    const done: Synced[] = [];
    const failed: Array<{ readonly mailbox: string; readonly error: string }> = [];
    results.forEach((r, i) => {
      const { id, mailbox } = jobs[i]!;
      if (r.status === 'rejected') {
        failed.push({ mailbox, error: r.reason instanceof Error ? r.reason.message : String(r.reason) });
      } else if (r.value.provider !== 'none') {
        done.push(r.value);
        if (r.value.goesOn) void this.pollAccount(id);
      }
    });
    if (done.length === 0 && failed.length > 0) {
      throw new Error(failed.map((f) => `Could not fetch mail for ${f.mailbox}: ${f.error}`).join('; '));
    }
    return {
      synced: done.reduce((sum, r) => sum + r.synced, 0),
      provider: [...new Set(done.map((r) => r.provider))].join(', ') || 'none',
      mailboxes: done.length + failed.length,
      failed,
      goesOn: done.some((r) => r.goesOn),
    };
  }

  /** Asks Gmail for the mailbox set up in the settings; undefined when that is not one of Gmail. */
  private async configuredGmail(): Promise<AccountRequest | undefined> {
    const token = await this.configuredGmailToken();
    if (!token) return undefined;
    return (url, within, method) => this.askConfiguredGmail(token, url, { method, signal: within });
  }

  private askOpenly(url: string, init: MailRequestInit): Promise<Response> {
    return orLost(pinnedEmailHttpsFetch(url, this.transport?.fetchImpl ?? fetch, this.transport?.dnsLookupFn, init));
  }

  /** Nothing is known to renew this token with, so the person hears what to do when it has run out. */
  private async askConfiguredGmail(token: string, url: string, init: MailRequestInit): Promise<Response> {
    const resp = await this.askOpenly(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}` } });
    if (resp.status !== 401) return resp;
    await resp.body?.cancel().catch(() => {});
    throw new SignInOverError('The access token of Google stored as GMAIL_ACCESS_TOKEN has run out. Connect the mailbox as an account with a refresh token and its client ID: they keep it signed in.');
  }

  /** Fetches what came in for the IMAP or Gmail mailbox set up in the settings. */
  async syncInbound(limit = 10, signal?: AbortSignal): Promise<InboundSync> {
    if (this.disposed) {
      throw new Error(SWITCHED_OFF);
    }
    return runSingleFlight(this.inboundSyncs, 'default', (sharedSignal) => this.noting('default', async (): Promise<InboundSync> => {
      const mailbox = await this.defaultMailbox();
      if (this.disposed || !mailbox) return { synced: 0, provider: 'none' };
      const until = AbortSignal.any([this.disposeController.signal, sharedSignal]);
      return { provider: mailbox.kind === 'gmail' ? 'gmail' : 'imap', ...(await this.syncMailbox(mailbox, limit, until)) };
    }, sharedSignal), signal);
  }

  /**
   * One page of the mails, the newest first, and how many there are in all; with a query, of those that hold every word
   * of it. Listing received messages records external exposure for the calling session.
   */
  async page(wanted: WantedMails, signal?: AbortSignal): Promise<{ readonly messages: EmailMessageRecord[]; readonly total: number }> {
    const { rowIds, total } = await this.rowsOf(wanted, signal);
    return { messages: await this.mailsInRows(rowIds, wanted, signal), total };
  }

  private async rowsOf({ folder, query, limit, offset = 0 }: WantedMails, signal: AbortSignal | undefined): Promise<MailRows> {
    if (folder !== undefined && !VALID_FOLDERS.has(folder)) {
      throw new Error(`Invalid email folder: "${String(folder)}"`);
    }
    return pageOfMails(this.reads, { folder, query, limit, offset }, signal);
  }

  private async mailsInRows(
    rowIds: readonly number[],
    { previewChars, sessionId }: WantedMails,
    signal: AbortSignal | undefined,
  ): Promise<EmailMessageRecord[]> {
    const chars = previewChars === undefined ? undefined : Math.max(0, Math.floor(previewChars) || 0);
    const text = chars === undefined || chars >= SHORTEST_BEGINNING ? `(${WHOLE_TEXT})` : 'body';
    const body = chars === undefined
      ? `${text} AS body`
      : `CASE WHEN length(${text}) > ${chars} THEN rtrim(substr(${text}, 1, ${chars})) || '…' ELSE ${text} END AS body`;
    const found = await this.reads.rows<MailRow & { readonly r: number }>(
      `SELECT rowid AS r, id, folder, from_addr, to_addr, reply_to, subject, ${body}, received_at, account_id, thread_id, message_id,
              in_reply_to, references_hdr, uid, flags_json, triage_status
       FROM mod_emails WHERE rowid IN (SELECT value FROM json_each(?))`,
      [JSON.stringify(rowIds)],
      signal,
    );
    const byRowId = new Map([...found].map((row) => [row.r, row]));
    const rows = rowIds.flatMap((r) => byRowId.get(r) ?? []);
    const attached = await attachmentsOfListed(this.reads, rows.map((row) => row.id), signal);
    return this.mailsFor(rows, normalizeEmailSessionId(sessionId), attached);
  }

  /**
   * One page of the mails, for which older ones are fetched from their servers until it is full or there are no more.
   * `hasOlder` tells that some are left there, `problems` which mailboxes could not be asked for this page.
   */
  async wholePage(wanted: WantedMails, signal?: AbortSignal): Promise<Awaited<ReturnType<EmailService['page']>> & {
    readonly hasOlder: boolean;
    readonly problems: readonly OnServer[];
  }> {
    for (let isFirst = true; ; isFirst = false) {
      // Looked at before the list, or mails that come in meanwhile would be in neither
      const missing = this.older.missingIn(wanted);
      const { rowIds, lastAt = 0, total } = await this.rowsOf(wanted, signal);
      const isFull = rowIds.length >= wanted.limit;
      const inPage = missing.filter(({ before }) => !isFull || lastAt < before);
      const problems = inPage.filter(({ error }) => error !== undefined);
      if (inPage.length === (isFirst ? 0 : problems.length)) {
        return { messages: await this.mailsInRows(rowIds, wanted, signal), total, hasOlder: missing.length > problems.length, problems };
      }
      await this.older.fetchNext(wanted, { retry: isFirst, signal });
    }
  }

  /** Reading an inbound email marks the reading session as externally exposed (prompt-injection defense). */
  async read(id: string, sessionId?: string): Promise<EmailMessageRecord> {
    const row = this.rowOf(id);
    if (!row) throw new Error('This email is not here.');
    const isIncomplete = isIncompleteMail(this.db, row.id);
    const mail = this.mailsFor([await this.withWholeText(row)], normalizeEmailSessionId(sessionId))[0]!;
    return isIncomplete ? { ...mail, isIncomplete } : mail;
  }

  private async withWholeText(row: MailRow): Promise<MailRow> {
    return row.text_rest ? { ...row, body: await this.longTexts.read(row), text_rest: null } : row;
  }

  private async configuredFromAddress(isAtHand = false): Promise<string | undefined> {
    return (await this.lookupAsync('SMTP_FROM', isAtHand)) ?? (await this.lookupAsync('SMTP_USER', isAtHand));
  }

  /**
   * The mailbox set up in the settings of this service instead of as an account; a mail goes out from it where no account
   * is named, unless only its IMAP server is set up. `problem` says why it can't be used now. `isAtHand`: with what is
   * known now, without waiting for another password manager.
   */
  async configuredMailbox(isAtHand = false): Promise<SettingsMailboxInfo | null> {
    const problemWith = (err: unknown): string => (err instanceof Error ? err.message : String(err));
    let problem: string | undefined;
    let canSend = true;
    try {
      canSend = Boolean(await this.configuredGmailToken(isAtHand) ?? await this.resolveDefaultSmtpConfigAsync(isAtHand));
    } catch (err) {
      problem = problemWith(err);
    }
    if (!canSend) {
      try {
        if (!(await this.resolveDefaultImapConfigAsync(isAtHand))) return null;
      } catch (err) {
        problem = problemWith(err);
      }
    }
    const address = await (canSend ? this.configuredFromAddress(isAtHand) : this.lookupAsync('IMAP_USER', isAtHand)).catch(() => undefined);
    return { ...(address ? { address } : {}), ...(canSend ? {} : { canSend }), ...(problem === undefined ? {} : { problem }) };
  }

  /** The connected account a mail goes out from when none is named: the only one that can send. */
  private accountToSendFrom(fromAddr?: string): EmailAccountRecord {
    const accounts = this.accounts.listAccounts();
    const able = accounts.filter(canSendMail);
    const named = able.filter((a) => sameForAddress(a.emailAddress) === sameForAddress(fromAddr ?? ''));
    if (named[0]) return named[0];
    if (able.length === 1) return able[0]!;
    if (able.length > 1) {
      throw new Error(`Several email accounts are connected. Name the one to send from: ${able.map(describeAccount).join(', ')}.`);
    }
    if (accounts.length > 0) {
      throw new Error(`No connected email account can send mail. The SMTP server is missing for: ${accounts.map(describeAccount).join(', ')}.`);
    }
    throw new Error('No mailbox is connected that can send mail. Connect one first.');
  }

  /** The id of the account meant by its address or label; undefined for the mailbox set up in the settings. */
  async senderNamed(name: string): Promise<string | undefined> {
    const wanted = name.trim().toLowerCase();
    const accounts = this.accounts.listAccounts();
    const isWanted = (address: string): boolean => sameForAddress(address) === sameForAddress(wanted);
    const byAddress = accounts.filter((a) => isWanted(a.emailAddress));
    const matches = byAddress.length > 0 ? byAddress : accounts.filter((a) => a.label.toLowerCase() === wanted || a.id === name.trim());
    const match = matches.find(canSendMail) ?? matches[0];
    if (match && (byAddress.length > 0 || matches.length === 1)) return match.id;
    const configured = await this.configuredMailbox();
    if (!match && configured?.address && isWanted(configured.address)) {
      if (configured.canSend === false) throw this.cannotSend(configured.address, configured);
      return undefined;
    }
    const known = [...(configured?.address && configured.canSend !== false ? [configured.address] : []), ...accounts.map(describeAccount)];
    throw new Error(
      `${match ? 'Several email accounts are' : 'No email account is'} named "${name}". ${known.length > 0 ? `Use one of these addresses: ${known.join(', ')}.` : 'None is connected.'}`,
    );
  }

  /**
   * The id of the account an answer goes out from when none is named: the one the answered mail came to. Undefined for
   * the mailbox set up in the settings, and when that mailbox is not connected any more.
   */
  async accountToAnswerFrom(mailId: string): Promise<string | undefined> {
    const { accountId = 'default' } = this.answeredMail(mailId);
    const account = accountId === 'default' ? null : this.accounts.getAccount(accountId);
    if (account && canSendMail(account)) return accountId;
    if (!account && accountId !== 'default') return undefined;
    const configured = await this.configuredMailbox();
    if (!account && configured?.canSend !== false) return undefined;
    throw this.cannotSend(`The mail came to ${account ? describeAccount(account) : configured?.address ?? SETTINGS_MAILBOX}, which`, configured);
  }

  private cannotSend(who: string, configured: SettingsMailboxInfo | null): Error {
    const able = [
      ...(configured?.address && configured.canSend !== false ? [configured.address] : []),
      ...this.accounts.listAccounts().filter(canSendMail).map(describeAccount),
    ];
    return new Error(`${who} cannot send: its SMTP server is missing.${able.length > 0 ? ` These can: ${able.join(', ')}.` : ''}`);
  }

  /** The connected account a mail belongs to, in words; undefined for the mailbox set up in the settings. */
  accountOf(mail: EmailMessageRecord): string | undefined {
    const account = mail.accountId && mail.accountId !== 'default' ? this.accounts.getAccount(mail.accountId) : null;
    return account ? describeAccount(account) : undefined;
  }

  private answeredMail(id: string): MailHead {
    const mail = this.headOf(id.trim());
    if (!mail) throw new Error('This email is not here.');
    if (mail.folder === 'drafts') throw new Error(`"${id}" is a draft. Name the mail that is answered.`);
    return mail;
  }

  /**
   * What an answered mail says about its conversation. The mail service is asked for what is not stored here: the
   * Message-ID Gmail and Outlook gave a mail sent from here, and what earlier versions left out.
   */
  private async askForThread(mail: MailHead): Promise<MailThread & { readonly accountId: string }> {
    const accountId = mail.accountId ?? 'default';
    const provider = accountId === 'default' ? 'gmail-oauth' : this.accounts.getAccount(accountId)?.provider;
    const hasMadeUpId = mail.folder === 'sent' && isComposedMessageId(mail.messageId);
    const known = { ...mail, accountId };
    const { signal } = this.disposeController;
    let found: MailThread | undefined;
    try {
      if (provider === 'gmail-oauth' && (!mail.messageId || hasMadeUpId || mail.threadId?.startsWith(LOCAL_THREAD))) {
        const request = await this.apiRequestOf(accountId, provider, signal);
        const names = this.namesOf(accountId);
        found = request && await askGmailForThread(mailApi('Gmail', request, signal), {
          receivedAt: mail.receivedAt,
          isSentFromHere: hasMadeUpId,
          isIt: (gmailId) => names.map((name) => gmailExternalId(name, gmailId)).some((id) => mail.id === externalMailId(id) || mail.id === sentMailId(id)),
        });
      } else if (provider === 'msgraph-oauth' && mail.messageId && (hasMadeUpId || !(mail.references ?? mail.inReplyTo))) {
        const request = await this.apiRequestOf(accountId, provider, signal);
        const api = request && mailApi('Outlook', request, signal);
        if (api && hasMadeUpId) {
          const to = parseRecipients(mail.toAddr).mailboxes[0]!.address;
          found = { messageId: await askOutlookForSentId(api, { sentAt: mail.receivedAt, to, subject: mail.subject }) };
        } else if (api) {
          found = await askOutlookForThread(api, mail.messageId);
        }
      }
    } catch { /* the reply goes out with what is known here */ }
    if (!found) return known;
    const clean = (value: string | undefined): string | undefined => (value && sanitizeInboundHeader(value)) || undefined;
    const thread = {
      messageId: clean(found.messageId) ?? mail.messageId,
      inReplyTo: mail.inReplyTo ?? clean(found.inReplyTo),
      references: mail.references ?? clean(found.references),
      threadId: found.threadId ?? mail.threadId,
    };
    this.db.query('UPDATE mod_emails SET message_id = ?, in_reply_to = ?, references_hdr = ?, thread_id = ? WHERE id = ?')
      .run(thread.messageId ?? null, thread.inReplyTo ?? null, thread.references ?? null, thread.threadId ?? null, mail.id);
    return { ...thread, accountId };
  }

  /** Sends a mail and keeps it as sent. With `signal` it can be stopped until its last step. */
  async send(mail: OutgoingMail, { signal, onLastStep }: Sending = {}): Promise<SentMail> {
    const { draftId } = mail;
    if (draftId !== undefined && this.draftsOnTheWay.has(draftId)) throw new Error('This draft is being sent already.');
    signal?.throwIfAborted();
    const stopping = new AbortController();
    const onStop = (): void => stopping.abort(signal?.reason);
    signal?.addEventListener('abort', onStop, { once: true });
    if (draftId !== undefined) this.draftsOnTheWay.add(draftId);
    try {
      return await this.handIn(mail, {
        signal: AbortSignal.any([this.disposeController.signal, stopping.signal]),
        onLastStep: () => {
          signal?.removeEventListener('abort', onStop);
          return onLastStep?.();
        },
      });
    } finally {
      signal?.removeEventListener('abort', onStop);
      if (draftId !== undefined) this.draftsOnTheWay.delete(draftId);
    }
  }

  private async handIn(input: OutgoingMail, { signal, onLastStep }: Sending): Promise<SentMail> {
    const { mailboxes, header: safeTo } = parseRecipients(assertNoHeaderInjection(input.to, 'to'));
    const draft = input.draftId === undefined ? undefined : this.headOf(input.draftId);
    if (draft === null || (draft && draft.folder !== 'drafts')) {
      throw new Error('This draft is not in Drafts any more: it was sent, changed or deleted somewhere else. Save it again before you send it.');
    }
    let targetAccount = input.accountId ? this.accounts.getAccount(input.accountId) : null;
    if (input.accountId && !targetAccount) {
      throw new Error('This mailbox is not connected.');
    }
    const explicitFrom = input.fromAddr !== undefined ? assertNoHeaderInjection(input.fromAddr, 'fromAddr') : undefined;
    if (explicitFrom !== undefined && !SINGLE_EMAIL_RE.test(explicitFrom)) {
      throw new Error(`Invalid sender email: "${explicitFrom}"`);
    }
    const safeSubject = assertNoHeaderInjection(input.subject, 'subject');
    if (!safeSubject) throw new Error('Email subject cannot be empty');
    const given: OutgoingFile[] = [];
    for (const attachment of input.attachments ?? []) given.push(await readLargeAttachment(attachment));
    let gmailToken: string | undefined;
    let defaultSmtp: Awaited<ReturnType<EmailService['resolveDefaultSmtpConfigAsync']>> = null;
    if (!this.sender && !targetAccount) {
      gmailToken = await this.configuredGmailToken();
      defaultSmtp = gmailToken ? null : await this.resolveDefaultSmtpConfigAsync();
      if (!gmailToken && !defaultSmtp) targetAccount = this.accountToSendFrom(explicitFrom);
    }
    const safeFrom = explicitFrom ?? targetAccount?.emailAddress ?? (await this.configuredFromAddress()) ?? 'operator@local.invalid';

    const answered = input.repliesTo === undefined ? undefined : await this.askForThread(this.answeredMail(input.repliesTo));
    const reference = answered && referenceTo(answered);
    const inReplyTo = input.inReplyTo ?? reference?.inReplyTo ?? draft?.inReplyTo;
    const references = input.references ?? reference?.references ?? draft?.references?.split(/\s+/);
    const safeInReplyTo = inReplyTo !== undefined
      ? (assertNoHeaderInjection(inReplyTo, 'inReplyTo') || undefined)
      : undefined;
    const safeReferences = references !== undefined
      ? references.map((r) => assertNoHeaderInjection(r, 'references')).filter(Boolean)
      : undefined;
    const acctScope = targetAccount?.id ?? 'default';
    // M-15: Scope Message-ID thread merging strictly per accountId (never merge across different accounts)
    const answeredThreadId = answered?.accountId === acctScope && answered.threadId
      ? answered.threadId
      : safeInReplyTo
        ? this.db.query<{ thread_id: string | null }, [string, string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? AND account_id = ? LIMIT 1').get(safeInReplyTo, acctScope)?.thread_id ?? undefined
        : undefined;
    const ofDraft = draft ? (await this.filesBeforeSender(draft, input, signal)).filter(({ id }) => !input.takenOff?.includes(id)) : [];
    const added = input.files ?? [];
    for (const file of added) if ('read' in file) assertTaken(targetAccount?.provider ?? (gmailToken ? 'gmail-oauth' : undefined), file);
    const { files, written, letGo } = await this.takeFiles([...ofDraft, ...added], { draftId: draft?.id, signal, others: given });
    // Written in the meantime, like the files
    const text = this.longTexts.keep(input.body);
    text.catch(() => { /* whoever waits for it hears of it */ });
    try {
      const writtenAt = Date.now();
      const mail = await composeRfc5322Message({
        from: safeFrom,
        to: safeTo,
        subject: safeSubject,
        body: input.body,
        ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
        ...(safeReferences && safeReferences.length > 0 ? { references: safeReferences } : {}),
        date: new Date(writtenAt),
        files,
      }, signal);
      const sentDraft: SentDraft | undefined = draft && {
        id: draft.id,
        savedAt: input.draftSavedAt ?? draft.receivedAt,
        look: await lookOfDraft({ toAddr: input.to, subject: safeSubject, body: input.body, inReplyTo: safeInReplyTo }, files.map(({ id }) => id)),
      };
      const handedOver = async (): Promise<HandedOver> => {
        const { body, rest } = await text;
        return {
          messageId: mail.messageId,
          fromAddr: safeFrom,
          toAddr: safeTo,
          subject: safeSubject,
          body,
          text_rest: rest,
          accountId: acctScope,
          threadId: answeredThreadId,
          inReplyTo: safeInReplyTo,
          references: safeReferences?.join(' ') || undefined,
          writtenAt,
          draft: sentDraft,
        };
      };
      const sending: Sending = {
        signal,
        onLastStep: async () => {
          await written;
          const noted = await handedOver();
          signal?.throwIfAborted();
          await onLastStep?.();
          this.noteSending(noted, files);
        },
      };
      /** Whether its mailbox is to have a copy, which SMTP doesn't see to. */
      let needsCopy: boolean | Promise<boolean> = false;
      let result: { readonly messageId: string } | undefined;
      let inGmail: Awaited<ReturnType<typeof sendWithGmail>> | undefined;
      const gmailThread = answeredThreadId?.startsWith(LOCAL_THREAD) ? undefined : answeredThreadId;
      const sendOverSmtp = (host: string, port: number, user: string, pass: string): Promise<{ readonly messageId: string }> => sendViaSmtp({
        host,
        port,
        user,
        pass,
        from: safeFrom,
        to: safeTo,
        subject: safeSubject,
        body: input.body,
        mail,
        dnsLookupFn: this.transport?.dnsLookupFn,
        socketFactory: this.transport?.smtpSocketFactory,
        ...sending,
      });
      signal?.throwIfAborted();
      try {
        if (this.sender) {
          await sending.onLastStep?.();
          result = await this.sender({
            to: mailboxes.map((m) => m.address).join(', '),
            subject: safeSubject,
            body: input.body,
            ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
            ...(safeReferences && safeReferences.length > 0 ? { references: safeReferences } : {}),
            ...(files.length > 0
              ? { attachments: files.map(({ filename, contentType, sizeBytes, read }) => ({ filename, contentType, contentBase64: base64Of(read(0, sizeBytes)) })) }
              : {}),
          });
        } else if (targetAccount) {
          if (targetAccount.provider === 'gmail-oauth') {
            inGmail = await sendWithGmail(await this.accounts.mailLine(targetAccount.id, 'gmail-oauth', sending), mail, gmailThread);
          } else if (targetAccount.provider === 'msgraph-oauth') {
            result = await this.accounts.sendViaMicrosoftGraph(targetAccount.id, {
              to: safeTo,
              subject: safeSubject,
              body: input.body,
              ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
              ...(safeReferences && safeReferences.length > 0 ? { references: safeReferences } : {}),
              files,
              ...sending,
            });
          } else {
            const creds = await this.accounts.readCredentialsAsync(targetAccount.id);
            if (!targetAccount.smtpHost || !creds?.username || !creds.password) {
              throw signInMissing(targetAccount);
            }
            needsCopy = Boolean(targetAccount.imapHost);
            result = await sendOverSmtp(targetAccount.smtpHost, targetAccount.smtpPort ?? 587, creds.username, creds.password);
          }
        } else if (gmailToken) {
          inGmail = await sendWithGmail({
            ...sending,
            ask: (url, init) => this.askConfiguredGmail(gmailToken, url, init),
            askOpenly: (url, init) => this.askOpenly(url, init),
          }, mail, gmailThread);
        } else if (defaultSmtp) {
          needsCopy = this.resolveDefaultImapConfigAsync().then((imap) => {
            if (imap) this.settingsMailboxIs(nameOfImap(imap));
            return imap !== null;
          }, () => true);
          result = await sendOverSmtp(defaultSmtp.host, defaultSmtp.port, defaultSmtp.user, defaultSmtp.pass);
        }
      } catch (err) {
        // Without a refusal it may have gone out, and its draft says so from now on
        const isRefused = !(err instanceof MailEndUnknownError) && !this.disposed;
        if (isRefused) this.addedFiles.drop(this.sentMails.end(mail.messageId));
        else this.mailsChanged();
        throw err;
      }
      if (inGmail) result = { messageId: inGmail.id ?? mail.messageId };
      try {
        const kept = await this.keepSent(await handedOver(), files, {
          gmail: inGmail, threadId: inGmail?.threadId, needsCopy: await needsCopy,
        });
        return { ...kept, body: input.body, ...(result?.messageId ? { relayMessageId: result.messageId } : {}) };
      } catch (err) {
        throw new Error(`The mail went out, but it could not be kept among the sent mails here: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    } finally {
      letGo();
      void text.then((held) => held.letGo(), () => {});
    }
  }

  /**
   * Notes that a mail can go out from now on, for its draft to say so when nobody hears any more whether it did. The
   * files that were made for it are listed, so that they are still here then.
   */
  private noteSending(mail: HandedOver, files: readonly FileOfMail[]): void {
    const { draft } = mail;
    // Gmail can be handed a mail a second time.
    if (!draft || this.sentMails.openSending(mail.messageId)) return;
    this.db.transaction(() => {
      const copies = files.filter(({ id }) => this.findAttachment(id) === null);
      for (const copy of copies) this.listFile(NO_MAIL, copy);
      this.sentMails.begin({ ...mail, draft, files: files.map((file) => ({ id: file.id, name: file.filename, isCopy: copies.includes(file) })) });
    })();
  }

  /**
   * Does something with the draft that a mail was sent from, if it is still there, as it is at that moment. `stays`: it
   * was saved anew since then and says something else.
   */
  private async withDraftNow<T>(draft: SentDraft | undefined, use: (now: MailHead | undefined, stays: boolean) => T): Promise<T> {
    if (!draft) return use(undefined, false);
    for (;;) {
      const now = this.draftOf(draft.id);
      const stays = now !== undefined && now.receivedAt !== draft.savedAt && await this.lookNow(now.id) !== draft.look;
      if (this.draftOf(draft.id)?.receivedAt === now?.receivedAt) return use(now, stays);
    }
  }

  /** Keeps a mail that went out among the sent ones, and takes the draft away that it was sent from unless that says something else by now. */
  private async keepSent(mail: HandedOver, files: readonly FileOfMail[], { gmail, threadId, needsCopy = false }: {
    /** What Gmail calls it. */
    readonly gmail?: { readonly id?: string | undefined } | undefined;
    readonly threadId?: string | undefined;
    readonly needsCopy?: boolean | undefined;
  } = {}): Promise<MailHead & DraftOfSent> {
    const { draft, accountId, subject, inReplyTo } = mail;
    /** For the files that the draft keeps. */
    const copies = new Map<string, FileOfMail>();
    const held: Array<() => void> = [];
    const store = (goneDraft: MailHead | undefined, draftStays: boolean): MailHead & DraftOfSent => {
      const copyInGmail = gmail?.id ? gmailExternalId(accountId, gmail.id) : undefined;
      const gmailRowId = copyInGmail ? sentMailId(copyInGmail) : undefined;
      const rowId = gmailRowId && !this.isStored(gmailRowId) ? gmailRowId : `sent_${randomUUID().slice(0, 10)}`;
      // A sync that ran in between can have fetched Gmail's own copy already
      if (copyInGmail) this.deleteMail(externalMailId(copyInGmail), 'sent');
      const left = this.db.transaction(() => {
        this.db.query(
          `INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, text_rest, received_at, account_id, thread_id, message_id, in_reply_to, references_hdr)
           VALUES (?, 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          rowId, mail.fromAddr, mail.toAddr, subject, mail.body, mail.text_rest ?? null, Date.now(), accountId,
          threadId ?? mail.threadId ?? localThread(accountId, inReplyTo || bareSubject(subject) || rowId),
          mail.messageId, inReplyTo ?? null, mail.references ?? null,
        );
        for (const file of files) this.listFile(rowId, copies.get(file.id) ?? file);
        if (needsCopy) this.sentMails.addMissingCopy({ mailId: rowId, writtenAt: mail.writtenAt });
        this.sentMails.end(mail.messageId);
        return goneDraft && this.takeDraftOut(goneDraft);
      })();
      // The mail is out, so the answer doesn't wait for Gmail to delete the draft
      if (goneDraft) this.letGoOfDraft(goneDraft.id, left);
      this.mailsChanged();
      return {
        ...this.headOf(rowId)!,
        ...(left && goneDraft && isDraftOfGmail(goneDraft.id) ? { stillIn: 'Gmail' as const } : {}),
        ...(draftStays ? { draftStays } : {}),
      };
    };
    try {
      for (;;) {
        let shared: readonly FileOfMail[] = [];
        const kept = await this.withDraftNow(draft, (now, stays) => {
          if (stays) shared = files.filter(({ id }) => !copies.has(id) && this.findAttachment(id)?.emailId === now?.id);
          return shared.length > 0 ? undefined : store(stays ? undefined : now, stays);
        });
        if (kept) return kept;
        const taken = await this.takeFiles(shared.map(({ id, filename }) => ({ id, name: filename })), {});
        held.push(taken.letGo);
        await taken.written;
        shared.forEach(({ id }, i) => copies.set(id, taken.files[i]!));
      }
    } finally {
      for (const letGo of held) letGo();
    }
  }
}
