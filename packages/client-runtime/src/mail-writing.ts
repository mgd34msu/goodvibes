/** What a mail that is being written begins with, and which account it goes out from. */

/** An address the user can send from; '' is the mailbox set up in the settings of the service. */
export interface MailSender {
  readonly id: string;
  readonly name: string;
}

export interface MailAccounts {
  readonly accounts: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly provider: string;
    readonly emailAddress: string;
    readonly smtpHost?: string | undefined;
  }>;
  readonly configuredSender?: { readonly address?: string | undefined } | undefined;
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

/** Says when a reply cannot go out from the account the mail came to. */
export function otherSenderNotice(senders: readonly MailSender[], mail: Pick<AnsweredMail, 'accountId'>): string | undefined {
  if (!senders[0] || senderOfAccount(senders, mail.accountId)) return undefined;
  return `The account this mail is in cannot send. Your reply goes out from ${senders[0].name}.`;
}
