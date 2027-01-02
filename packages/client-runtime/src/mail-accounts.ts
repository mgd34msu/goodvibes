/** The mailboxes the mails come from, and connecting one. */
import { NO_TOKENS, signInWith, tokensProblem, type AccountTokens } from './mail-oauth-fields.ts';
import type { GoodVibesClient } from './client.ts';

export const MAIL_PROVIDERS = { 'imap-smtp': 'Any mailbox, over IMAP and SMTP', 'gmail-oauth': 'Gmail', 'msgraph-oauth': 'Outlook / Microsoft 365' } as const;

export interface MailAccount {
  readonly id: string;
  readonly label: string;
  readonly provider: keyof typeof MAIL_PROVIDERS;
  readonly emailAddress: string;
  readonly imapHost?: string | undefined;
  readonly imapPort?: number | undefined;
  readonly smtpHost?: string | undefined;
  readonly smtpPort?: number | undefined;
  /** Why it is not read at the moment. */
  readonly problem?: string | undefined;
}

export interface MailAccounts {
  readonly accounts: readonly MailAccount[];
  /** The mailbox set up in the settings of the service. With `canSend` false it only receives. */
  readonly configuredSender?: {
    readonly address?: string | undefined;
    readonly canSend?: boolean | undefined;
    readonly problem?: string | undefined;
  } | undefined;
}

/** What removing a connected mailbox does. */
export const REMOVING_MAILBOX = 'Its sign-in is deleted. The mails that came from it stay here. Their files that you have not saved open again once it is connected again.';

export const loadMailAccounts = (client: Pick<GoodVibesClient, 'call'>): Promise<MailAccounts> => client.call<MailAccounts>('email.accounts.list', {});

/** What a person fills in to connect a mailbox. */
export interface MailAccountDraft {
  /** Of a connected mailbox whose servers or password are changed. A password left empty stays as it is. */
  readonly id?: string | undefined;
  readonly label: string;
  readonly provider: MailAccount['provider'];
  readonly address: string;
  readonly imapHost: string;
  readonly smtpHost: string;
  /** Without one it is the address, or of a connected mailbox the one that is saved. */
  readonly user: string;
  readonly password: string;
  readonly tokens: AccountTokens;
}

export const EMPTY_MAIL_ACCOUNT: MailAccountDraft = {
  label: '', provider: 'imap-smtp', address: '', imapHost: '', smtpHost: '', user: '', password: '', tokens: NO_TOKENS,
};

export const mailUserHelp = (isConnected: boolean): string =>
  (isConnected ? 'Leave it empty to keep the saved one.' : 'Only when your mail server wants another one than the email address.');

const USUAL_IMAP_PORT = 993;
const USUAL_SMTP_PORT = 587;
export const IMAP_SERVER_HELP = `A port other than ${USUAL_IMAP_PORT} goes after it, as in imap.example.com:1993.`;
export const SMTP_SERVER_HELP = `A port other than ${USUAL_SMTP_PORT} goes after it, as in smtp.example.com:465.`;

/** A server the way a person types it: with its port where that isn't the usual one. */
const typedServer = (host: string | undefined, port: number | undefined, usualPort: number): string => (
  host && port !== undefined && port !== usualPort ? `${host}:${port}` : host ?? ''
);

function readServer(typed: string, usualPort: number): { readonly host: string; readonly port: number } {
  const withPort = /^(.*):\s*(\d+)$/.exec(typed.trim());
  return withPort?.[1] === undefined ? { host: typed.trim(), port: usualPort } : { host: withPort[1].trim(), port: Number(withPort[2]) };
}

const isPort = (port: number): boolean => port >= 1 && port <= 65_535;

/** Changing a mailbox that is connected, or signing in to it again: only the secrets are missing. */
export const mailAccountAgain = ({ id, label, provider, emailAddress, imapHost, imapPort, smtpHost, smtpPort }: MailAccount): MailAccountDraft => ({
  ...EMPTY_MAIL_ACCOUNT,
  ...(provider === 'imap-smtp' ? { id } : {}),
  label,
  provider,
  address: emailAddress,
  imapHost: typedServer(imapHost, imapPort, USUAL_IMAP_PORT),
  smtpHost: typedServer(smtpHost, smtpPort, USUAL_SMTP_PORT),
});

/** What keeps a mailbox from being connected, or changed. `connected` are those there are. */
export function mailAccountProblem(
  { id, label, provider, address, imapHost, smtpHost, password, tokens }: MailAccountDraft, connected: ReadonlyArray<Pick<MailAccount, 'id'>>,
): string | undefined {
  if (id !== undefined && !connected.some((account) => account.id === id)) return 'This mailbox is not connected any more';
  if (!label.trim()) return 'Enter a name for it';
  if (!address.trim()) return 'Enter your email address there';
  if (provider !== 'imap-smtp') return tokensProblem(tokens);
  const imap = readServer(imapHost, USUAL_IMAP_PORT);
  if (!imap.host) return 'Enter the address of the IMAP server';
  if (!isPort(imap.port)) return 'The port of the IMAP server is a number from 1 to 65535';
  if (!isPort(readServer(smtpHost, USUAL_SMTP_PORT).port)) return 'The port of the SMTP server is a number from 1 to 65535';
  return password.trim() || id !== undefined ? undefined : 'Enter the password';
}

export async function connectMailbox(
  client: GoodVibesClient, { id, label, provider, address, imapHost, smtpHost, user, password, tokens }: MailAccountDraft,
): Promise<void> {
  const username = user.trim() || (id === undefined ? address.trim() : '');
  const imap = readServer(imapHost, USUAL_IMAP_PORT);
  const smtp = readServer(smtpHost, USUAL_SMTP_PORT);
  await client.call('email.accounts.register', {
    ...(id === undefined ? {} : { id }),
    label: label.trim(),
    provider,
    emailAddress: address.trim(),
    ...(provider === 'imap-smtp'
      ? {
          imapHost: imap.host,
          imapPort: imap.port,
          ...(smtp.host ? { smtpHost: smtp.host, smtpPort: smtp.port } : {}),
          ...(username || password.trim()
            ? { credentials: { ...(username ? { username } : {}), ...(password.trim() ? { password: password.trim() } : {}) } }
            : {}),
        }
      : signInWith(provider, tokens)),
  });
}
