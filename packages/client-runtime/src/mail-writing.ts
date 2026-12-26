/** Writing a mail: what it begins with, which account it goes out from, sending it, and keeping it as a draft. */
import type { GoodVibesClient } from './client.ts';
import type { MailAccounts } from './mail-accounts.ts';

/** What was written into a mail that is neither sent nor discarded yet. */
export interface UnsentMail {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  /** The sender that was chosen; missing while it is the usual one. */
  readonly from?: string | undefined;
  /** The mail it answers: its id, or what a stored draft that is an answer says of it. */
  readonly answers?: {
    readonly id?: string | undefined;
    readonly subject: string;
    readonly inReplyTo?: string | undefined;
    readonly references?: string | undefined;
  } | undefined;
  /** The stored draft that is gone on with. */
  readonly draftId?: string | undefined;
  /** When that draft was saved as it is gone on with here. */
  readonly draftSavedAt?: number | undefined;
  /** The files it had then. */
  readonly draftFiles?: readonly MailFile[] | undefined;
  /** The files that were added to it. The service has them. */
  readonly files?: readonly MailFile[] | undefined;
  /** The ids of files of the stored draft that are not to go along any more. */
  readonly takenOff?: readonly string[] | undefined;
}

/** A file that goes along with a mail. */
export interface MailFile {
  readonly id: string;
  readonly name: string;
  readonly sizeBytes: number;
}

export interface MailDraft {
  readonly id: string;
  readonly toAddr?: string | undefined;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: number;
  readonly accountId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  readonly attachments?: ReadonlyArray<{ readonly id: string; readonly filename: string; readonly sizeBytes: number }> | undefined;
}

/** An address the user can send from; '' is the mailbox set up in the settings of the service. */
export interface MailSender {
  readonly id: string;
  readonly name: string;
}

export interface AnsweredMail {
  readonly id: string;
  readonly folder: string;
  readonly fromAddr: string;
  readonly toAddr?: string | undefined;
  readonly replyTo?: string | undefined;
  readonly subject: string;
  readonly accountId?: string | undefined;
}

export function mailSenders({ accounts, configuredSender }: MailAccounts): MailSender[] {
  return [
    ...(configuredSender ? [{ id: '', name: configuredSender.address ?? 'The mailbox set up in the settings' }] : []),
    ...accounts.filter((a) => a.provider !== 'imap-smtp' || a.smtpHost).map((a) => ({ id: a.id, name: `${a.label} (${a.emailAddress})` })),
  ];
}

/** The sender that belongs to an account as mails name it. */
export function senderOfAccount(senders: readonly MailSender[], accountId: string | undefined): MailSender | undefined {
  return senders.find(({ id }) => id === (accountId === 'default' ? '' : accountId ?? ''));
}

/** A reply goes to where the mail wants its answers, and one to an own mail to the same people again. */
export function replyStart(mail: AnsweredMail): { readonly to: string; readonly subject: string } {
  return {
    to: mail.folder === 'sent' ? mail.toAddr ?? '' : mail.replyTo ?? mail.fromAddr,
    subject: /^re:/i.test(mail.subject) ? mail.subject : `Re: ${mail.subject}`,
  };
}

const filesOfDraft = ({ attachments = [] }: Pick<MailDraft, 'attachments'>): readonly MailFile[] => (
  attachments.map(({ id, filename, sizeBytes }) => ({ id, name: filename, sizeBytes }))
);

/** A draft as it is gone on with. */
export function draftToWrite(draft: MailDraft): UnsentMail {
  const { id, toAddr, subject, body, receivedAt, accountId, inReplyTo, references } = draft;
  return {
    to: toAddr ?? '',
    subject,
    body,
    ...(accountId ? { from: accountId === 'default' ? '' : accountId } : {}),
    ...(inReplyTo ? { answers: { subject: subject.replace(/^re:\s*/i, ''), inReplyTo, references } } : {}),
    draftId: id,
    draftSavedAt: receivedAt,
    draftFiles: filesOfDraft(draft),
  };
}

/** The files that go along with a mail as it is now: those of the stored draft first, as they were when it was opened to go on with it. */
export function filesOfMail(
  { files = [], takenOff = [], draftSavedAt, draftFiles }: UnsentMail, draft: Pick<MailDraft, 'attachments' | 'receivedAt'> | undefined,
): readonly MailFile[] {
  const isAsBefore = draftFiles === undefined || draft?.receivedAt === draftSavedAt;
  const ofDraft = (isAsBefore ? filesOfDraft(draft ?? {}) : draftFiles).filter(({ id }) => !takenOff.includes(id));
  return [...ofDraft, ...files.filter(({ id }) => !ofDraft.some((file) => file.id === id))];
}

type FileName = Pick<MailFile, 'id' | 'name'>;

/** The files of a mail, and the version of the draft it goes on with. */
function ofWritten({ draftId, draftSavedAt, draftFiles, files = [], takenOff = [] }: UnsentMail): {
  readonly draftSavedAt?: number;
  readonly draftFiles?: readonly FileName[];
  readonly files?: readonly FileName[];
  readonly takenOff?: readonly string[];
} {
  const named = (list: readonly MailFile[]): readonly FileName[] => list.map(({ id, name }) => ({ id, name }));
  return {
    ...(draftId && draftSavedAt !== undefined ? { draftSavedAt } : {}),
    ...(draftId && draftFiles ? { draftFiles: named(draftFiles) } : {}),
    ...(files.length > 0 ? { files: named(files) } : {}),
    ...(takenOff.length > 0 ? { takenOff } : {}),
  };
}

/** What ties a mail to the one it answers. */
function threadOf({ answers, draftId }: UnsentMail): { readonly repliesTo?: string; readonly inReplyTo?: string; readonly references?: string } {
  if (answers?.id) return { repliesTo: answers.id };
  if (answers) return answers.inReplyTo ? { inReplyTo: answers.inReplyTo, references: answers.references ?? '' } : {};
  return draftId ? { inReplyTo: '', references: '' } : {};
}

/** A mail that was sent or saved. */
export interface MailHandedIn {
  /** What is to be said of the draft it goes on with, once that is known. Nothing when that is gone. */
  readonly remark?: Promise<string | undefined> | undefined;
}

export async function sendMail(client: GoodVibesClient, mail: UnsentMail, from: MailSender | undefined): Promise<MailHandedIn> {
  const { draftId } = mail;
  const { references, ...thread } = threadOf(mail);
  const { stillIn, draftStays } = await client.call<{ stillIn?: string; draftStays?: boolean }>('email.send', {
    to: mail.to.trim(),
    subject: mail.subject.trim(),
    body: mail.body,
    ...(from?.id ? { accountId: from.id } : {}),
    ...(draftId ? { draftId } : {}),
    ...ofWritten(mail),
    ...thread,
    ...(references === undefined ? {} : { references: references.split(/\s+/).filter(Boolean) }),
  });
  if (draftStays) return { remark: Promise.resolve('The mail was sent. Its draft was changed in the meantime, so it is still in Drafts.') };
  if (!stillIn || !draftId) return {};
  // The mail is out. Deleting its draft at the mail service can take longer, and is tried again by itself.
  return {
    remark: client.call<{ stillIn?: string }>('email.drafts.gone', { id: draftId }, { isShown: true }).then(
      (left) => (left.stillIn ? `The mail was sent. Its draft could not be deleted in ${left.stillIn} yet; GoodVibes tries again.` : undefined),
      () => undefined,
    ),
  };
}

/** Keeps a mail among the drafts, in place of the one it goes on with unless that says something else by now. */
export async function saveDraft(client: GoodVibesClient, mail: UnsentMail, from: MailSender | undefined): Promise<MailHandedIn> {
  const { draftStays, filesGone = [] } = await client.call<{ draftStays?: boolean; filesGone?: readonly string[] }>('email.drafts.save', {
    ...(mail.draftId ? { id: mail.draftId } : {}),
    toAddr: mail.to.trim(),
    subject: mail.subject.trim(),
    body: mail.body,
    accountId: from?.id || 'default',
    syncRemote: false,
    ...ofWritten(mail),
    ...threadOf(mail),
  });
  if (!draftStays && filesGone.length === 0) return {};
  const names = new Intl.ListFormat('en').format(filesGone.map((name) => `"${name}"`));
  return {
    remark: Promise.resolve([
      filesGone.length === 0 ? 'Saved in Drafts.'
        : filesGone.length === 1 ? `Saved in Drafts without ${names}, which is not here any more. Add it again.`
          : `Saved in Drafts without ${names}, which are not here any more. Add them again.`,
      ...(draftStays ? ['The draft was changed in the meantime, so there are two now: that one and yours.'] : []),
    ].join(' ')),
  };
}

/** Deletes a draft and says when the mail account it came from still has it. */
export async function deleteDraft(client: GoodVibesClient, id: string): Promise<string | undefined> {
  const { stillIn } = await client.call<{ stillIn?: string }>('email.drafts.delete', { id });
  return stillIn ? `Deleted the draft here. It could not be deleted in ${stillIn} yet; GoodVibes tries again.` : undefined;
}

/** Says when a reply cannot go out from the account the mail came to. */
export function otherSenderNotice(senders: readonly MailSender[], mail: Pick<AnsweredMail, 'accountId'>): string | undefined {
  if (!senders[0] || senderOfAccount(senders, mail.accountId)) return undefined;
  return `The account this mail is in cannot send. Your reply goes out from ${senders[0].name}.`;
}
