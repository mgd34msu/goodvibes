/** Writing a mail: what it begins with, which account it goes out from, sending it, and keeping it as a draft. */
import { shortTitle } from '@goodvibes/contracts';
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
  /** What it said then. */
  readonly draftSaid?: Pick<UnsentMail, 'to' | 'subject' | 'body'> | undefined;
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
    ...(configuredSender && configuredSender.canSend !== false ? [{ id: '', name: configuredSender.address ?? 'The mailbox set up in the settings' }] : []),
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
  const said = { to: toAddr ?? '', subject, body };
  return {
    ...said,
    ...(accountId ? { from: accountId === 'default' ? '' : accountId } : {}),
    ...(inReplyTo ? { answers: { subject: subject.replace(/^re:\s*/i, ''), inReplyTo, references } } : {}),
    draftId: id,
    draftSavedAt: receivedAt,
    draftFiles: filesOfDraft(draft),
    draftSaid: said,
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

const namesText = (names: readonly string[]): string => new Intl.ListFormat('en').format(names.map((name) => `"${name}"`));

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
  return {
    remark: Promise.resolve([
      filesGone.length === 0 ? 'Saved in Drafts.'
        : filesGone.length === 1 ? `Saved in Drafts without ${namesText(filesGone)}, which is not here any more. Add it again.`
          : `Saved in Drafts without ${namesText(filesGone)}, which are not here any more. Add them again.`,
      ...(draftStays ? ['The draft was changed in the meantime, so there are two now: that one and yours.'] : []),
    ].join(' ')),
  };
}

/** Whether something was typed into it or added to it, and not only looked at or taken away. */
function hasOwnWords({ to, subject, body, draftId, draftSaid, files = [] }: UnsentMail): boolean {
  if (files.length > 0) return true;
  if (!draftId) return body.trim() !== '';
  const isSame = draftSaid && draftSaid.to === to && draftSaid.subject === subject && draftSaid.body === body;
  return !isSame && `${to}${subject}${body}`.trim() !== '';
}

const MAX_NAME_CHARS = 80;

/** What is known of the draft or the answered mail that something was typed into, as the beginning of a sentence. */
function goneMail({ draftId, draftSaid, answers, subject }: UnsentMail): string {
  const name = (draftId ? draftSaid?.subject ?? subject : answers?.subject ?? '').trim();
  return `The ${draftId ? 'draft' : 'mail'}${name && ` "${shortTitle(name, MAX_NAME_CHARS)}"`} is not there any more`;
}

/** What became of a mail that was typed and left there. */
export interface TypedMailKept {
  /** The app needs it no more: it is among the drafts, or the same went out. */
  readonly isOver: boolean;
  readonly remark?: string | undefined;
}

/**
 * Makes what was typed into a draft or an answer a draft of its own when the draft or the answered mail (`id`) is gone.
 * Throws when the service can't be asked, or is an older one that can't do it.
 */
export async function keepTyped(client: Pick<GoodVibesClient, 'call'>, id: string, mail: UnsentMail): Promise<TypedMailKept> {
  if (!hasOwnWords(mail)) return { isOver: false };
  const { draftId, from } = mail;
  const { isSaved, isSent, filesGone = [], notSavedBecause } = await client.call<{
    isSaved?: boolean; isSent?: boolean; filesGone?: readonly string[]; notSavedBecause?: string;
  }>('email.drafts.keepTyped', {
    ...(draftId ? { id: draftId, ...threadOf(mail) } : { repliesTo: id }),
    toAddr: mail.to.trim(),
    subject: mail.subject.trim(),
    body: mail.body,
    ...(from ? { accountId: from } : {}),
    ...ofWritten(mail),
  }, { isRepeatable: true, isShown: true });
  if (notSavedBecause !== undefined) {
    return { isOver: false, remark: `${goneMail(mail)}, and what you had typed could not be saved in Drafts yet: ${notSavedBecause}` };
  }
  if (!isSaved) return { isOver: isSent === true };
  return {
    isOver: true,
    remark: [
      `${goneMail(mail)}, so ${draftId ? 'what you had typed into it was saved in Drafts as a new one' : 'the answer you had typed was saved in Drafts'}.`,
      ...(filesGone.length === 0 ? []
        : filesGone.length === 1 ? [`The file ${namesText(filesGone)} is not here any more. Add it again.`]
          : [`The files ${namesText(filesGone)} are not here any more. Add them again.`]),
    ].join(' '),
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
