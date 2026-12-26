/** The mailboxes the mails come from, and connecting one. */
import { NO_TOKENS, signInWith, tokensProblem, type AccountTokens } from './account-tokens.ts';
import type { GoodVibesClient } from './client.ts';

export const MAIL_PROVIDERS = { 'imap-smtp': 'Any mailbox, over IMAP and SMTP', 'gmail-oauth': 'Gmail', 'msgraph-oauth': 'Outlook / Microsoft 365' } as const;

export interface MailAccount {
  readonly id: string;
  readonly label: string;
  readonly provider: keyof typeof MAIL_PROVIDERS;
  readonly emailAddress: string;
  readonly imapHost?: string | undefined;
  readonly smtpHost?: string | undefined;
  /** Why it is not read at the moment. */
  readonly problem?: string | undefined;
}

export interface MailAccounts {
  readonly accounts: readonly MailAccount[];
  /** The mailbox set up in the settings of the service. */
  readonly configuredSender?: { readonly address?: string | undefined; readonly problem?: string | undefined } | undefined;
}

export const loadMailAccounts = (client: Pick<GoodVibesClient, 'call'>): Promise<MailAccounts> => client.call<MailAccounts>('email.accounts.list', {});

/** What a person fills in to connect a mailbox. */
export interface MailAccountDraft {
  readonly label: string;
  readonly provider: MailAccount['provider'];
  readonly address: string;
  readonly imapHost: string;
  readonly smtpHost: string;
  readonly password: string;
  readonly tokens: AccountTokens;
}

export const EMPTY_MAIL_ACCOUNT: MailAccountDraft = {
  label: '', provider: 'imap-smtp', address: '', imapHost: '', smtpHost: '', password: '', tokens: NO_TOKENS,
};

/** Signing in again to a mailbox that is connected: only the secrets are missing. */
export const mailAccountAgain = ({ label, provider, emailAddress, imapHost = '', smtpHost = '' }: MailAccount): MailAccountDraft => ({
  ...EMPTY_MAIL_ACCOUNT, label, provider, address: emailAddress, imapHost, smtpHost,
});

/** What keeps a mailbox from being connected. */
export function mailAccountProblem({ label, provider, address, imapHost, password, tokens }: MailAccountDraft): string | undefined {
  if (!label.trim()) return 'Enter a name for it';
  if (!address.trim()) return 'Enter your email address there';
  if (provider !== 'imap-smtp') return tokensProblem(tokens);
  if (!imapHost.trim()) return 'Enter the address of the IMAP server';
  return password.trim() ? undefined : 'Enter the password';
}

export async function connectMailbox(client: GoodVibesClient, { label, provider, address, imapHost, smtpHost, password, tokens }: MailAccountDraft): Promise<void> {
  const isImap = provider === 'imap-smtp';
  await client.call('email.accounts.register', {
    label: label.trim(),
    provider,
    emailAddress: address.trim(),
    ...(isImap
      ? {
          imapHost: imapHost.trim(),
          ...(smtpHost.trim() ? { smtpHost: smtpHost.trim() } : {}),
          credentials: { username: address.trim(), password: password.trim() },
        }
      : signInWith(provider, tokens)),
  });
}
